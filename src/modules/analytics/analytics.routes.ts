import { Router } from "express";
import { adminOnly, currentUser, sellerOnly, shopperOnly } from "../../middleware/auth.js";
import * as service from "./analytics.service.js";

export const analyticsRouter = Router();

analyticsRouter.get("/user", ...shopperOnly, async (req, res) => {
  res.json(await service.userOverview(currentUser(req)._id));
});

analyticsRouter.get("/seller", ...sellerOnly, async (req, res) => {
  res.json(await service.sellerOverview(currentUser(req)._id));
});

analyticsRouter.get("/admin", ...adminOnly, async (_req, res) => {
  res.json(await service.adminOverview());
});
