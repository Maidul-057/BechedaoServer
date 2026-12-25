import { Router } from "express";
import { z } from "zod";
import { adminOnly, currentUser, sellerOnly, shopperOnly } from "../../middleware/auth.js";
import { idParams } from "../../utils/query.js";
import { notify } from "../notifications/notifications.service.js";
import { createOrderBody, ordersQuery, reasonBody } from "./orders.schema.js";
import * as service from "./orders.service.js";

export const ordersRouter = Router();

// Buyer (users and sellers alike)
ordersRouter.post("/", ...shopperOnly, async (req, res) => {
  const { listingId, shippingAddress } = createOrderBody.parse(req.body);
  res.status(201).json(await service.createOrder(currentUser(req), listingId, shippingAddress));
});

ordersRouter.get("/mine", ...shopperOnly, async (req, res) => {
  res.json(await service.listOrders(ordersQuery.parse(req.query), { buyerId: currentUser(req)._id }));
});

ordersRouter.get("/mine/:id", ...shopperOnly, async (req, res) => {
  res.json(await service.getOrder(idParams.parse(req.params).id, { buyerId: currentUser(req)._id }));
});

ordersRouter.post("/mine/:id/deliver", ...shopperOnly, async (req, res) => {
  const user = currentUser(req);
  const order = await service.advanceOrder(idParams.parse(req.params).id, { buyerId: user._id }, "delivered");
  await notify(order.sellerId, {
    type: "order",
    title: "Order delivered",
    message: `${user.name} confirmed delivery of ${order.orderNumber}.`,
    link: "/dashboard/seller/sales",
  });
  res.json({ message: "Marked as delivered." });
});

ordersRouter.post("/mine/:id/cancel", ...shopperOnly, async (req, res) => {
  await service.cancelOrder(currentUser(req), idParams.parse(req.params).id);
  res.json({ message: "Order cancelled." });
});

ordersRouter.post("/mine/:id/refund-request", ...shopperOnly, async (req, res) => {
  await service.requestRefund(currentUser(req), idParams.parse(req.params).id, reasonBody.parse(req.body).reason);
  res.json({ message: "Refund requested." });
});

// Seller. An order reaches the seller once it has been paid.
ordersRouter.get("/sales", ...sellerOnly, async (req, res) => {
  const scope = { sellerId: currentUser(req)._id, paymentStatus: { $in: ["paid" as const, "refunded" as const] } };
  res.json(await service.listOrders(ordersQuery.parse(req.query), scope));
});

ordersRouter.patch("/sales/:id/status", ...sellerOnly, async (req, res) => {
  const { status } = z.object({ status: z.enum(["shipped", "delivered"]) }).parse(req.body);
  const order = await service.advanceOrder(idParams.parse(req.params).id, { sellerId: currentUser(req)._id }, status);
  await service.notifyBuyerOfStatus(order);
  res.json({ message: `Marked as ${status}.` });
});

// Admin
ordersRouter.get("/manage", ...adminOnly, async (req, res) => {
  res.json(await service.listOrders(ordersQuery.parse(req.query), {}));
});

ordersRouter.get("/manage/:id", ...adminOnly, async (req, res) => {
  res.json(await service.getOrder(idParams.parse(req.params).id, {}));
});

ordersRouter.post("/manage/:id/refund", ...adminOnly, async (req, res) => {
  const { approve } = z.object({ approve: z.boolean() }).parse(req.body);
  await service.resolveRefund(idParams.parse(req.params).id, approve);
  res.json({ message: approve ? "Refund issued." : "Refund request declined." });
});
