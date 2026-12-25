import { randomInt } from "node:crypto";
import type { Filter, ObjectId } from "mongodb";
import { collections } from "../../config/db.js";
import type { Order, OrderStatus, ShippingAddress, User } from "../../config/types.js";
import { badRequest, conflict, notFound } from "../../utils/errors.js";
import { contains, lookupUser, pageFacet, toPage } from "../../utils/query.js";
import { PUBLIC_LISTING } from "../listings/listings.service.js";
import { notify, notifyAdmins } from "../notifications/notifications.service.js";
import { abandonOpenPayments, refundPaidOrder } from "../payments/payments.service.js";
import type { OrdersQuery } from "./orders.schema.js";

// No 0/O or 1/I, so numbers can be read out over the phone.
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const newOrderNumber = () =>
  `BD-${Array.from({ length: 7 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")}`;

export async function createOrder(buyer: User, listingId: ObjectId, shippingAddress: ShippingAddress) {
  const listing = await collections.listings.findOne({ ...PUBLIC_LISTING, _id: listingId });
  if (!listing) throw conflict("This item is no longer available.");
  if (listing.sellerId.equals(buyer._id)) throw badRequest("You cannot buy your own listing.");

  const now = new Date();
  const details = {
    shippingAddress,
    amount: listing.price,
    listingSnapshot: {
      title: listing.title,
      image: listing.images[0]!,
      condition: listing.condition,
      location: listing.location,
    },
    updatedAt: now,
  };

  // Coming back to checkout continues the same unpaid order rather than piling up new ones.
  const existing = await collections.orders.findOneAndUpdate(
    { buyerId: buyer._id, listingId, status: "pending", paymentStatus: { $in: ["unpaid", "failed"] } },
    { $set: details },
    { returnDocument: "after" },
  );
  if (existing) return existing;

  const order = {
    ...details,
    orderNumber: newOrderNumber(),
    buyerId: buyer._id,
    sellerId: listing.sellerId,
    listingId,
    status: "pending",
    paymentStatus: "unpaid",
    timeline: [{ status: "pending", at: now }],
    refundRequest: null,
    createdAt: now,
  } as unknown as Order;
  const { insertedId } = await collections.orders.insertOne(order);
  return { ...order, _id: insertedId };
}

const joinReview = [
  { $lookup: { from: "reviews", localField: "_id", foreignField: "orderId", as: "review" } },
  { $set: { review: { $ifNull: [{ $first: "$review" }, null] } } },
];

const joinPayment = [
  {
    $lookup: {
      from: "payments",
      localField: "_id",
      foreignField: "orderId",
      as: "payment",
      pipeline: [
        { $match: { status: { $in: ["paid", "refunded"] } } },
        { $sort: { createdAt: -1 } },
        { $limit: 1 },
        { $project: { transactionId: 1, method: 1, status: 1, createdAt: 1 } },
      ],
    },
  },
  { $set: { payment: { $ifNull: [{ $first: "$payment" }, null] } } },
];

export async function listOrders(query: OrdersQuery, scope: Filter<Order>) {
  const filter: Filter<Order> = {};
  if (query.status) filter.status = query.status;
  if (query.paymentStatus) filter.paymentStatus = query.paymentStatus;
  if (query.refund) filter["refundRequest.status"] = "requested";
  if (query.from || query.to) {
    // "to" is inclusive, so go up to the start of the following day.
    filter.createdAt = {
      ...(query.from && { $gte: query.from }),
      ...(query.to && { $lt: new Date(query.to.getTime() + 86_400_000) }),
    };
  }
  if (query.search) {
    const text = contains(query.search);
    const people = await collections.users
      .find({ $or: [{ name: text }, { email: text }, { businessName: text }] }, { projection: { _id: 1 } })
      .limit(200)
      .toArray();
    const ids = people.map((person) => person._id);
    filter.$or = [
      { orderNumber: text },
      { "listingSnapshot.title": text },
      { buyerId: { $in: ids } },
      { sellerId: { $in: ids } },
      { $expr: { $eq: [{ $toString: "$_id" }, query.search.toLowerCase()] } },
    ];
  }

  const [result] = await collections.orders
    .aggregate<{ items: Order[]; total: number }>([
      // The scope is ANDed on, so no filter value can widen what the caller may see.
      { $match: { $and: [filter, scope] } },
      { $sort: { createdAt: -1, _id: -1 } },
      ...pageFacet(query.page, query.limit, [
        ...lookupUser("buyerId", "buyer", ["email", "phone"]),
        ...lookupUser("sellerId", "seller"),
        ...joinReview,
      ]),
    ])
    .toArray();
  return toPage(result?.items ?? [], result?.total ?? 0, query.page, query.limit);
}

export async function getOrder(id: ObjectId, scope: Filter<Order>) {
  const [order] = await collections.orders
    .aggregate<Order>([
      { $match: { $and: [{ _id: id }, scope] } },
      ...lookupUser("buyerId", "buyer", ["email", "phone"]),
      ...lookupUser("sellerId", "seller", ["phone", "email"]),
      ...joinReview,
      ...joinPayment,
    ])
    .toArray();
  if (!order) throw notFound("Order");
  return order;
}

/** Moves an order one step along the flow. The filter makes the change atomic. */
export async function advanceOrder(id: ObjectId, scope: Filter<Order>, to: "shipped" | "delivered") {
  const from: OrderStatus = to === "shipped" ? "confirmed" : "shipped";
  const now = new Date();
  const order = await collections.orders.findOneAndUpdate(
    { $and: [{ _id: id, status: from, paymentStatus: "paid" }, scope] },
    { $set: { status: to, updatedAt: now }, $push: { timeline: { status: to, at: now } } },
    { returnDocument: "after" },
  );
  if (!order) {
    const current = await collections.orders.findOne({ $and: [{ _id: id }, scope] });
    if (!current) throw notFound("Order");
    throw conflict(`This order is ${current.status}, so it cannot be marked as ${to}.`);
  }
  return order;
}

export async function notifyBuyerOfStatus(order: Order) {
  await notify(order.buyerId, {
    type: "order",
    title: order.status === "shipped" ? "Your order is on the way" : "Order delivered",
    message:
      order.status === "shipped"
        ? `"${order.listingSnapshot.title}" has been shipped. Mark it as delivered when it arrives.`
        : `"${order.listingSnapshot.title}" was marked as delivered. Leave a review for the seller.`,
    link: `/dashboard/orders/${order._id}`,
  });
}

export async function cancelOrder(buyer: User, id: ObjectId) {
  const order = await collections.orders.findOne({ _id: id, buyerId: buyer._id });
  if (!order) throw notFound("Order");
  if (order.status !== "pending") throw conflict("Only unpaid orders can be cancelled. Request a refund instead.");

  // Close the payment page first, so nobody can pay for an order that is being cancelled.
  await abandonOpenPayments(order._id);
  const now = new Date();
  const { matchedCount } = await collections.orders.updateOne(
    { _id: id, status: "pending", paymentStatus: { $in: ["unpaid", "failed"] } },
    { $set: { status: "cancelled", updatedAt: now }, $push: { timeline: { status: "cancelled", at: now } } },
  );
  if (!matchedCount) throw conflict("This order was already paid. Request a refund instead.");
}

export async function requestRefund(buyer: User, id: ObjectId, reason: string) {
  const order = await collections.orders.findOneAndUpdate(
    { _id: id, buyerId: buyer._id, paymentStatus: "paid", "refundRequest.status": { $nin: ["requested", "rejected"] } },
    { $set: { refundRequest: { reason, status: "requested", requestedAt: new Date() }, updatedAt: new Date() } },
  );
  if (!order) throw conflict("A refund cannot be requested for this order.");
  await notifyAdmins({
    type: "order",
    title: "Refund requested",
    message: `${buyer.name} asked for a refund on ${order.orderNumber}.`,
    link: "/dashboard/admin/orders?refund=requested",
  });
}

export async function resolveRefund(id: ObjectId, approve: boolean) {
  const order = await collections.orders.findOne({ _id: id });
  if (!order) throw notFound("Order");

  if (!approve) {
    const { matchedCount } = await collections.orders.updateOne(
      { _id: id, "refundRequest.status": "requested" },
      { $set: { "refundRequest.status": "rejected", "refundRequest.resolvedAt": new Date(), updatedAt: new Date() } },
    );
    if (!matchedCount) throw conflict("There is no open refund request on this order.");
    await notify(order.buyerId, {
      type: "order",
      title: "Refund request declined",
      message: `Your refund request for ${order.orderNumber} was declined. Contact support if you disagree.`,
      link: `/dashboard/orders/${id}`,
    });
    return;
  }

  await refundPaidOrder(order);
  // If it never left the seller, the item can go back on sale.
  if (order.status === "confirmed") {
    await collections.listings.updateOne({ _id: order.listingId, status: "sold" }, { $set: { status: "approved" } });
  }
  await notify(order.buyerId, {
    type: "payment",
    title: "Refund issued",
    message: `৳${order.amount.toLocaleString("en-US")} for ${order.orderNumber} is on its way back to you.`,
    link: `/dashboard/orders/${id}`,
  });
  await notify(order.sellerId, {
    type: "order",
    title: "Order refunded",
    message: `${order.orderNumber} ("${order.listingSnapshot.title}") was refunded. Do not ship it.`,
    link: "/dashboard/seller/sales",
  });
}

