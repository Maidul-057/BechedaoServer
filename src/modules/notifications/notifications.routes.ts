import { Router } from "express";
import { collections } from "../../config/db.js";
import { currentUser, requireAuth } from "../../middleware/auth.js";

export const notificationsRouter = Router();
notificationsRouter.use(requireAuth);

notificationsRouter.get("/", async (req, res) => {
  const userId = currentUser(req)._id;
  const [items, unread] = await Promise.all([
    collections.notifications.find({ userId }).sort({ createdAt: -1 }).limit(20).toArray(),
    collections.notifications.countDocuments({ userId, isRead: false }),
  ]);
  res.json({ items, unread });
});

notificationsRouter.patch("/read", async (req, res) => {
  await collections.notifications.updateMany({ userId: currentUser(req)._id, isRead: false }, { $set: { isRead: true } });
  res.json({ message: "All caught up." });
});
