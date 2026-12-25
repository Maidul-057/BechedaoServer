import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, test } from "node:test";
import { ObjectId } from "mongodb";
import type { Category, User } from "../src/config/types.js";
import {
  buy, call, checkout, collections, latestSession, makeCategory, makeListing, makeUser, payOnStripe, placeOrder, shippingAddress, stripeState, teardown,
} from "./helpers.js";

let seller: User, buyer: User, rival: User, admin: User, category: Category;
before(async () => {
  [seller, buyer, rival, admin] = await Promise.all([makeUser("seller"), makeUser("user"), makeUser("user"), makeUser("admin")]);
  category = await makeCategory();
});
after(teardown);

const orderById = (id: string) => collections.orders.findOne({ _id: new ObjectId(id) });
const paidCount = (id: string) => collections.payments.countDocuments({ orderId: new ObjectId(id), status: "paid" });

function webhook(sessionId: string, secret = "whsec_stub") {
  const payload = JSON.stringify({ id: "evt_1", object: "event", type: "checkout.session.completed", data: { object: { id: sessionId } } });
  const at = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret).update(`${at}.${payload}`).digest("hex");
  return call("/payments/webhook", { method: "POST", body: payload, headers: { "stripe-signature": `t=${at},v1=${signature}` } });
}

test("full purchase: pay, ship, deliver, review once", async () => {
  const listing = await makeListing(seller, category, { price: 7500 });
  const orderId = await placeOrder(buyer, listing);

  assert.equal((await call(`/orders/sales/${orderId}/status`, { as: seller, method: "PATCH", body: { status: "shipped" } })).status, 409);
  assert.equal((await checkout(buyer, orderId)).status, 200);
  assert.equal(latestSession().amount_total, 750_000);
  payOnStripe(latestSession().id);
  const back = await call(`/payments/callback?session_id=${latestSession().id}`);
  assert.equal(back.status, 303);
  assert.match(back.location!, new RegExp(`/payment/success\\?order=${orderId}$`));

  const order = await orderById(orderId);
  assert.deepEqual([order!.status, order!.paymentStatus], ["confirmed", "paid"]);
  assert.equal((await collections.listings.findOne({ _id: listing._id }))!.status, "sold");
  assert.ok(await collections.notifications.findOne({ userId: seller._id, title: "New order received" }));
  assert.ok(await collections.notifications.findOne({ userId: buyer._id, title: "Payment successful" }));

  const review = { orderId, rating: 5, comment: "Great seller, thanks!" };
  assert.equal((await call("/reviews", { as: buyer, method: "POST", body: review })).status, 409, "no review before delivery");
  assert.equal((await call(`/orders/mine/${orderId}/deliver`, { as: buyer, method: "POST" })).status, 409, "not shipped yet");
  assert.equal((await call(`/orders/sales/${orderId}/status`, { as: seller, method: "PATCH", body: { status: "shipped" } })).status, 200);
  assert.equal((await call(`/orders/mine/${orderId}/deliver`, { as: rival, method: "POST" })).status, 404, "someone else's order");
  assert.equal((await call(`/orders/mine/${orderId}/deliver`, { as: buyer, method: "POST" })).status, 200);

  const attempts = await Promise.all([1, 2, 3].map(() => call("/reviews", { as: buyer, method: "POST", body: review })));
  assert.deepEqual(attempts.map((attempt) => attempt.status).sort(), [201, 409, 409]);
});

test("the price comes from the database, whatever the browser sends", async () => {
  const listing = await makeListing(seller, category, { price: 9000 });
  const { body } = await call("/orders", {
    as: buyer,
    method: "POST",
    body: { listingId: listing._id, shippingAddress, amount: 1, price: 1, status: "delivered", paymentStatus: "paid" },
  });
  assert.deepEqual([body.amount, body.status, body.paymentStatus], [9000, "pending", "unpaid"]);
  await call("/payments/checkout", { as: buyer, method: "POST", body: { orderId: body._id, amount: 1 } });
  assert.equal(latestSession().amount_total, 900_000);
});

test("callback and webhook arriving together settle an order once", async () => {
  const listing = await makeListing(seller, category);
  const orderId = await placeOrder(buyer, listing);
  await checkout(buyer, orderId);
  const { id } = latestSession();
  payOnStripe(id);
  const results = await Promise.all([webhook(id), call(`/payments/callback?session_id=${id}`), webhook(id), call(`/payments/callback?session_id=${id}`)]);
  assert.deepEqual(results.map((result) => result.status), [200, 303, 200, 303]);
  assert.equal(await paidCount(orderId), 1);
  assert.equal((await orderById(orderId))!.timeline.length, 2);
  assert.equal(await collections.notifications.countDocuments({ userId: seller._id, message: { $regex: listing.title } }), 1);
  assert.equal(stripeState.refunds.length, 0);
  assert.equal((await checkout(buyer, orderId)).status, 409, "cannot pay twice");
});

test("a forged webhook or an unpaid session changes nothing", async () => {
  const orderId = await placeOrder(buyer, await makeListing(seller, category));
  await checkout(buyer, orderId);
  const session = latestSession();
  assert.equal((await webhook(session.id, "wrong")).status, 400);
  assert.match((await call(`/payments/callback?session_id=${session.id}`)).location!, /\/payment\/failed/);
  assert.equal((await orderById(orderId))!.paymentStatus, "unpaid");
  // Paid, but not the amount we asked for.
  payOnStripe(session.id);
  session.amount_total = 100;
  assert.match((await call(`/payments/callback?session_id=${session.id}`)).location!, /\/payment\/failed/);
  assert.equal((await orderById(orderId))!.paymentStatus, "unpaid");
});

test("an item is held while someone pays, and the hold ends on cancel", async () => {
  const listing = await makeListing(seller, category);
  const [mine, theirs] = [await placeOrder(buyer, listing), await placeOrder(rival, listing)];
  assert.equal((await checkout(buyer, mine)).status, 200);
  assert.equal((await checkout(rival, theirs)).status, 409);
  assert.equal((await call(`/listings/mine/${listing._id}`, { as: seller, method: "DELETE" })).status, 409, "seller cannot delete it mid-payment");

  const sessions = stripeState.sessions.size;
  assert.equal((await checkout(buyer, mine)).status, 200);
  assert.equal(stripeState.sessions.size, sessions, "resumes the open page");

  const { transactionId } = latestSession().metadata;
  assert.match((await call(`/payments/cancel?transaction_id=${transactionId}`)).location!, /\/payment\/cancelled/);
  assert.equal(latestSession().status, "expired");
  assert.equal((await orderById(mine))!.paymentStatus, "failed");
  assert.equal((await checkout(rival, theirs)).status, 200);
  payOnStripe(latestSession().id);
  await call(`/payments/callback?session_id=${latestSession().id}`);
  assert.equal((await orderById(mine))!.status, "cancelled", "the other unpaid order is closed");
  assert.equal((await checkout(buyer, mine)).status, 409, "a cancelled order cannot be paid");
});

test("money that arrives for a cancelled order is refunded", async () => {
  const orderId = await placeOrder(buyer, await makeListing(seller, category));
  await checkout(buyer, orderId);
  const { id } = latestSession();
  await collections.orders.updateOne({ _id: new ObjectId(orderId) }, { $set: { status: "cancelled" } });
  payOnStripe(id);
  assert.match((await call(`/payments/callback?session_id=${id}`)).location!, /\/payment\/refunded/);
  assert.ok(stripeState.refunds.includes(`pi_${id}`));
  assert.equal((await collections.payments.findOne({ sessionId: id }))!.status, "refunded");
});

test("cancelling: allowed before payment, refused after", async () => {
  const unpaid = await placeOrder(buyer, await makeListing(seller, category));
  await checkout(buyer, unpaid);
  assert.equal((await call(`/orders/mine/${unpaid}/cancel`, { as: rival, method: "POST" })).status, 404);
  assert.equal((await call(`/orders/mine/${unpaid}/cancel`, { as: buyer, method: "POST" })).status, 200);
  assert.equal(latestSession().status, "expired");
  const paid = await buy(buyer, await makeListing(seller, category));
  assert.equal((await call(`/orders/mine/${paid}/cancel`, { as: buyer, method: "POST" })).status, 409);
});

test("refund request goes through an admin and puts an unshipped item back on sale", async () => {
  const listing = await makeListing(seller, category);
  const orderId = await buy(buyer, listing);
  const { id } = latestSession();
  const reason = { reason: "The seller is not replying" };
  assert.equal((await call(`/orders/mine/${orderId}/refund-request`, { as: buyer, method: "POST", body: reason })).status, 200);
  assert.equal((await call(`/orders/mine/${orderId}/refund-request`, { as: buyer, method: "POST", body: reason })).status, 409);
  assert.equal((await call(`/orders/manage/${orderId}/refund`, { as: buyer, method: "POST", body: { approve: true } })).status, 403);
  assert.equal((await call(`/orders/manage/${orderId}/refund`, { as: admin, method: "POST", body: { approve: true } })).status, 200);
  assert.ok(stripeState.refunds.includes(`pi_${id}`));
  const order = await orderById(orderId);
  assert.deepEqual([order!.status, order!.paymentStatus, order!.refundRequest!.status], ["refunded", "refunded", "approved"]);
  assert.equal((await collections.listings.findOne({ _id: listing._id }))!.status, "approved");
  assert.equal((await call(`/orders/manage/${orderId}/refund`, { as: admin, method: "POST", body: { approve: true } })).status, 409);
});

test("sellers cannot buy their own items, and admins cannot buy", async () => {
  const listing = await makeListing(seller, category);
  const body = { listingId: listing._id, shippingAddress };
  assert.equal((await call("/orders", { as: seller, method: "POST", body })).status, 400);
  assert.equal((await call("/orders", { as: admin, method: "POST", body })).status, 403);
});
