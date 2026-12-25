import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { collections } from "../../config/db.js";
import { env } from "../../config/env.js";
import { adminOnly, currentUser, sellerOnly, shopperOnly } from "../../middleware/auth.js";
import { AppError, badRequest } from "../../utils/errors.js";
import { objectId, optionalText, pagination } from "../../utils/query.js";
import * as service from "./payments.service.js";

export const paymentsRouter = Router();

const listQuery = z.object({
  status: optionalText.pipe(z.enum(["pending", "paid", "failed", "refunded"]).optional()),
  ...pagination,
});

paymentsRouter.post("/checkout", ...shopperOnly, async (req, res) => {
  const { orderId } = z.object({ orderId: objectId }).parse(req.body);
  res.json({ url: await service.startCheckout(currentUser(req), orderId) });
});

/*
 * Stripe sends the buyer's browser to these two routes. There is no token on that request,
 * so nothing in the URL is trusted: the real state is always fetched from Stripe.
 */
paymentsRouter.get("/callback", async (req, res) => {
  try {
    const { session_id } = z.object({ session_id: z.string().startsWith("cs_") }).parse(req.query);
    const { outcome, orderId } = await service.settleSession(session_id);
    res.redirect(303, service.resultUrl(outcome, orderId));
  } catch (error) {
    console.error("Payment callback failed", error);
    res.redirect(303, service.resultUrl("failed"));
  }
});

paymentsRouter.get("/cancel", async (req, res) => {
  try {
    const { transaction_id } = z.object({ transaction_id: z.string() }).parse(req.query);
    const payment = await collections.payments.findOne({ transactionId: transaction_id });
    if (payment?.status !== "pending") {
      res.redirect(303, service.resultUrl("cancelled", payment?.orderId));
      return;
    }
    const { outcome } = await service.abandonPayment(payment);
    res.redirect(303, service.resultUrl(outcome === "failed" ? "cancelled" : outcome, payment.orderId));
  } catch (error) {
    console.error("Payment cancel failed", error);
    res.redirect(303, service.resultUrl("cancelled"));
  }
});

/** Covers buyers who close the tab before returning. Mounted in app.ts with a raw body parser. */
export const webhookHandler: RequestHandler = async (req, res) => {
  if (!env.STRIPE_WEBHOOK_SECRET) throw new AppError(503, "The webhook is not configured.");
  let event;
  try {
    event = service.stripe().webhooks.constructEvent(
      req.body,
      req.headers["stripe-signature"] ?? "",
      env.STRIPE_WEBHOOK_SECRET,
    );
  } catch {
    throw badRequest("Invalid webhook signature.");
  }

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    await service.settleSession(event.data.object.id);
  } else if (event.type === "checkout.session.expired" || event.type === "checkout.session.async_payment_failed") {
    const payment = await collections.payments.findOne({ sessionId: event.data.object.id, status: "pending" });
    if (payment) await service.markFailed(payment);
  }
  res.json({ received: true });
};

paymentsRouter.get("/mine", ...shopperOnly, async (req, res) => {
  res.json(await service.listPayments(listQuery.parse(req.query), { buyerId: currentUser(req)._id }));
});

paymentsRouter.get("/sales", ...sellerOnly, async (req, res) => {
  const scope = { sellerId: currentUser(req)._id, paymentStatus: { $in: ["paid" as const, "refunded" as const] } };
  res.json(await service.listPayments(listQuery.parse(req.query), scope));
});

paymentsRouter.get("/manage", ...adminOnly, async (req, res) => {
  const [page, totals] = await Promise.all([service.listPayments(listQuery.parse(req.query), {}), service.paymentTotals()]);
  res.json({ ...page, totals });
});
