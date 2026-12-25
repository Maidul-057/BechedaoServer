import { randomBytes } from "node:crypto";
import { MongoServerError, type Filter, type ObjectId } from "mongodb";
import Stripe from "stripe";
import { collections, inTransaction } from "../../config/db.js";
import { env } from "../../config/env.js";
import type { Order, Payment, User } from "../../config/types.js";
import { AppError, conflict, notFound } from "../../utils/errors.js";
import { lookupUser, pageFacet, toPage } from "../../utils/query.js";
import { PUBLIC_LISTING, notReserved } from "../listings/listings.service.js";
import { notify } from "../notifications/notifications.service.js";

const CURRENCY = "bdt";
const MINUTE = 60_000;
/** Stripe requires at least 30 minutes. The listing is held slightly longer than the page is open. */
const SESSION_MINUTES = 31;

const stripeClient = env.STRIPE_SECRET_KEY
  ? new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient() })
  : null;

export function stripe() {
  if (!stripeClient) throw new AppError(503, "Payments are not set up on this server yet.");
  return stripeClient;
}

const newTransactionId = () => `BDW-${Date.now().toString(36)}-${randomBytes(5).toString("hex")}`.toUpperCase();
const toMinorUnits = (taka: number) => Math.round(taka * 100);

/** Creates (or resumes) the Stripe payment page for an order and returns its URL. */
export async function startCheckout(buyer: User, orderId: ObjectId): Promise<string> {
  const gateway = stripe();
  const order = await collections.orders.findOne({ _id: orderId, buyerId: buyer._id });
  if (!order) throw notFound("Order");
  if (order.paymentStatus === "paid") throw conflict("This order has already been paid.");
  if (order.status !== "pending") throw conflict(`This order is ${order.status} and cannot be paid.`);

  // Hold the item so two buyers cannot be on the payment page for it at once.
  const listing = await collections.listings.findOneAndUpdate(
    { ...PUBLIC_LISTING, _id: order.listingId, $or: notReserved(order._id) },
    { $set: { reservedBy: order._id, reservedUntil: new Date(Date.now() + (SESSION_MINUTES + 1) * MINUTE) } },
    { returnDocument: "after" },
  );
  if (!listing) throw conflict("Someone else is buying this item right now, or it is no longer available.");

  // The amount always comes from the listing in the database, never from the request.
  const amount = listing.price;
  if (order.amount !== amount) await collections.orders.updateOne({ _id: order._id }, { $set: { amount } });

  const open = await collections.payments.findOne({ orderId, status: "pending" }, { sort: { createdAt: -1 } });
  if (open?.sessionId) {
    const session = await gateway.checkout.sessions.retrieve(open.sessionId);
    if (session.status === "complete") {
      await settleSession(session.id);
      return resultUrl("success", order._id);
    }
    if (session.status === "open" && session.url && open.amount === amount) return session.url;
    await abandonPayment(open);
    await collections.listings.updateOne(
      { _id: listing._id },
      { $set: { reservedBy: order._id, reservedUntil: listing.reservedUntil ?? null } },
    );
  }

  const transactionId = newTransactionId();
  const now = new Date();
  const payment = {
    orderId,
    transactionId,
    amount,
    method: "stripe",
    status: "pending",
    gatewayResponse: null,
    createdAt: now,
    updatedAt: now,
  } as unknown as Payment;
  await collections.payments.insertOne(payment);

  try {
    const session = await gateway.checkout.sessions.create(
      {
        mode: "payment",
        customer_email: buyer.email,
        client_reference_id: order._id.toString(),
        metadata: { transactionId, orderId: order._id.toString() },
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: CURRENCY,
              unit_amount: toMinorUnits(amount),
              product_data: { name: listing.title },
            },
          },
        ],
        expires_at: Math.floor(Date.now() / 1000) + SESSION_MINUTES * 60,
        success_url: `${env.SERVER_URL}/api/payments/callback?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${env.SERVER_URL}/api/payments/cancel?transaction_id=${transactionId}`,
      },
      { idempotencyKey: transactionId },
    );
    await collections.payments.updateOne({ transactionId }, { $set: { sessionId: session.id } });
    return session.url!;
  } catch (error) {
    console.error("Stripe checkout failed", error);
    await markFailed({ ...payment, orderId });
    throw new AppError(502, "The payment page could not be opened. Please try again.");
  }
}

export const resultUrl = (outcome: "success" | "failed" | "cancelled" | "refunded", orderId?: ObjectId) =>
  `${env.CLIENT_URL}/payment/${outcome}${orderId ? `?order=${orderId}` : ""}`;

/** Thrown inside the transaction when money arrived for something that can no longer be sold. */
class CannotFulfil extends Error {}

/**
 * The only place an order becomes paid. The browser callback and the webhook both end up here,
 * in any order and possibly at the same time. It asks Stripe directly what happened, and is safe
 * to run more than once.
 */
export async function settleSession(sessionId: string): Promise<{ outcome: "success" | "failed" | "refunded"; orderId: ObjectId }> {
  const session = await stripe().checkout.sessions.retrieve(sessionId);
  const payment = await collections.payments.findOne({ transactionId: session.metadata?.transactionId ?? "" });
  if (!payment) throw notFound("Payment");
  const { orderId } = payment;

  if (payment.status === "paid") return { outcome: "success", orderId };
  if (payment.status === "refunded") return { outcome: "refunded", orderId };
  if (session.payment_status !== "paid") return { outcome: "failed", orderId };
  if (session.amount_total !== toMinorUnits(payment.amount) || session.currency !== CURRENCY) {
    console.error(`Amount mismatch on ${payment.transactionId}`, session.amount_total, session.currency);
    return { outcome: "failed", orderId };
  }

  const intent = session.payment_intent;
  const gatewayResponse = {
    sessionId: session.id,
    paymentIntentId: typeof intent === "string" ? intent : (intent?.id ?? null),
    paymentStatus: session.payment_status,
    amountTotal: session.amount_total,
    currency: session.currency,
  };
  const now = new Date();

  try {
    const order = await inTransaction(async (tx) => {
      const claimed = await collections.payments.updateOne(
        { _id: payment._id, status: { $in: ["pending", "failed"] } },
        { $set: { status: "paid", gatewayResponse, updatedAt: now } },
        { session: tx },
      );
      if (!claimed.matchedCount) return null; // The other caller already settled it.

      const paidOrder = await collections.orders.findOneAndUpdate(
        { _id: orderId, status: "pending", paymentStatus: { $in: ["unpaid", "failed"] } },
        {
          $set: { status: "confirmed", paymentStatus: "paid", amount: payment.amount, updatedAt: now },
          $push: { timeline: { status: "confirmed", at: now, note: "Payment received" } },
        },
        { session: tx, returnDocument: "after" },
      );
      if (!paidOrder) throw new CannotFulfil();

      const sold = await collections.listings.updateOne(
        { ...PUBLIC_LISTING, _id: paidOrder.listingId },
        { $set: { status: "sold", isFeatured: false, reservedBy: null, reservedUntil: null, updatedAt: now } },
        { session: tx },
      );
      if (!sold.matchedCount) throw new CannotFulfil();
      return paidOrder;
    });
    if (order) await announceSale(order);
    return { outcome: "success", orderId };
  } catch (error) {
    const duplicate = error instanceof MongoServerError && error.code === 11000;
    if (!(error instanceof CannotFulfil) && !duplicate) throw error;

    // Paid, but the order was cancelled or the item is gone. Give the money back.
    await collections.payments.updateOne({ _id: payment._id }, { $set: { gatewayResponse } });
    await sendRefund({ ...payment, gatewayResponse });
    await collections.payments.updateOne({ _id: payment._id }, { $set: { status: "refunded", updatedAt: now } });
    const { modifiedCount } = await collections.orders.updateOne(
      { _id: orderId, paymentStatus: { $in: ["unpaid", "failed"] } },
      {
        $set: { status: "refunded", paymentStatus: "refunded", updatedAt: now },
        $push: { timeline: { status: "refunded", at: now, note: "Item no longer available" } },
      },
    );
    if (modifiedCount) {
      const order = await collections.orders.findOne({ _id: orderId });
      await notify(order!.buyerId, {
        type: "payment",
        title: "Payment refunded",
        message: `"${order!.listingSnapshot.title}" was no longer available, so your payment was refunded in full.`,
        link: `/dashboard/orders/${orderId}`,
      });
    }
    return { outcome: "refunded", orderId };
  }
}

async function announceSale(order: Order) {
  const title = order.listingSnapshot.title;
  await notify(order.sellerId, {
    type: "order",
    title: "New order received",
    message: `"${title}" was bought for ৳${order.amount.toLocaleString("en-US")}. Ship it to complete the sale.`,
    link: "/dashboard/seller/sales",
  });
  await notify(order.buyerId, {
    type: "payment",
    title: "Payment successful",
    message: `Your order ${order.orderNumber} for "${title}" is confirmed.`,
    link: `/dashboard/orders/${order._id}`,
  });

  // Anyone else with an unpaid order for this item has missed out.
  const losers = await collections.orders.find({ listingId: order.listingId, status: "pending" }).toArray();
  const now = new Date();
  await collections.orders.updateMany(
    { _id: { $in: losers.map((loser) => loser._id) }, status: "pending" },
    {
      $set: { status: "cancelled", updatedAt: now },
      $push: { timeline: { status: "cancelled", at: now, note: "Sold to another buyer" } },
    },
  );
  await notify(
    losers.map((loser) => loser.buyerId),
    { type: "order", title: "Item sold", message: `"${title}" was sold to another buyer.`, link: "/listings" },
  );
}

/** Closes the payment page if it is still open. If the buyer paid meanwhile, settles instead. */
export async function abandonPayment(payment: Payment): Promise<{ outcome: "success" | "failed" | "refunded" }> {
  if (payment.sessionId) {
    const session = await stripe().checkout.sessions.retrieve(payment.sessionId);
    if (session.status === "complete") return settleSession(session.id);
    if (session.status === "open") {
      try {
        await stripe().checkout.sessions.expire(session.id);
      } catch (error) {
        // Paid in the moment between the two calls: settle it. Anything else is a real failure.
        const latest = await stripe().checkout.sessions.retrieve(session.id);
        if (latest.status === "complete") return settleSession(session.id);
        if (latest.status === "open") throw error;
      }
    }
  }
  await markFailed(payment);
  return { outcome: "failed" };
}

export async function abandonOpenPayments(orderId: ObjectId) {
  for (const payment of await collections.payments.find({ orderId, status: "pending" }).toArray()) {
    await abandonPayment(payment);
  }
}

export async function markFailed(payment: Payment) {
  const now = new Date();
  await collections.payments.updateOne(
    { transactionId: payment.transactionId, status: "pending" },
    { $set: { status: "failed", updatedAt: now } },
  );
  await collections.orders.updateOne(
    { _id: payment.orderId, paymentStatus: "unpaid" },
    { $set: { paymentStatus: "failed", updatedAt: now } },
  );
  await collections.listings.updateOne(
    { reservedBy: payment.orderId },
    { $set: { reservedBy: null, reservedUntil: null } },
  );
}

async function sendRefund(payment: Payment) {
  if (payment.method === "demo") return; // Seeded records have no real charge behind them.
  const paymentIntent = payment.gatewayResponse?.paymentIntentId;
  if (typeof paymentIntent !== "string") throw new AppError(502, "This payment has no gateway reference to refund.");
  try {
    await stripe().refunds.create(
      { payment_intent: paymentIntent },
      { idempotencyKey: `refund-${payment.transactionId}` },
    );
  } catch (error) {
    // Already refunded (for example from the Stripe dashboard) is the result we wanted.
    if (error instanceof Stripe.errors.StripeError && error.code === "charge_already_refunded") return;
    console.error("Stripe refund failed", error);
    throw new AppError(502, "Stripe could not process the refund. Please try again.");
  }
}

export async function refundPaidOrder(order: Order) {
  const payment = await collections.payments.findOne({ orderId: order._id, status: "paid" });
  if (order.paymentStatus !== "paid" || !payment) throw conflict("Only paid orders can be refunded.");
  await sendRefund(payment);

  const now = new Date();
  await inTransaction(async (tx) => {
    await collections.payments.updateOne({ _id: payment._id }, { $set: { status: "refunded", updatedAt: now } }, { session: tx });
    await collections.orders.updateOne(
      { _id: order._id, paymentStatus: "paid" },
      {
        $set: {
          status: "refunded",
          paymentStatus: "refunded",
          updatedAt: now,
          ...(order.refundRequest && {
            "refundRequest.status": "approved" as const,
            "refundRequest.resolvedAt": now,
          }),
        },
        $push: { timeline: { status: "refunded", at: now } },
      },
      { session: tx },
    );
  });
}

export async function listPayments(
  query: { page: number; limit: number; status?: Payment["status"] | undefined },
  scope: Filter<Order>,
) {
  const [result] = await collections.payments
    .aggregate<{ items: unknown[]; total: number }>([
      { $match: query.status ? { status: query.status } : {} },
      { $lookup: { from: "orders", localField: "orderId", foreignField: "_id", as: "order", pipeline: [{ $match: scope }] } },
      { $unwind: "$order" },
      { $sort: { createdAt: -1, _id: -1 } },
      ...pageFacet(query.page, query.limit, [
        ...lookupUser("order.buyerId", "buyer"),
        ...lookupUser("order.sellerId", "seller"),
        {
          $project: {
            transactionId: 1,
            orderId: 1,
            amount: 1,
            method: 1,
            status: 1,
            createdAt: 1,
            buyer: 1,
            seller: 1,
            orderNumber: "$order.orderNumber",
            title: "$order.listingSnapshot.title",
          },
        },
      ]),
    ])
    .toArray();
  return toPage(result?.items ?? [], result?.total ?? 0, query.page, query.limit);
}

export async function paymentTotals() {
  const rows = await collections.payments
    .aggregate<{ _id: Payment["status"]; amount: number; count: number }>([
      { $group: { _id: "$status", amount: { $sum: "$amount" }, count: { $sum: 1 } } },
    ])
    .toArray();
  return Object.fromEntries(rows.map((row) => [row._id, { amount: row.amount, count: row.count }]));
}
