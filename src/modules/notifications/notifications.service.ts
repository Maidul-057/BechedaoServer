import type { ObjectId } from "mongodb";
import { collections, type New } from "../../config/db.js";
import type { Notification } from "../../config/types.js";

type Message = Pick<Notification, "type" | "title" | "message"> & { link?: string };

/**
 * Notifications are a side effect. If writing one fails, the order or approval that
 * triggered it must still succeed, so failures are logged and not thrown.
 */
export async function notify(userIds: ObjectId | ObjectId[], message: Message) {
  const recipients = Array.isArray(userIds) ? userIds : [userIds];
  if (recipients.length === 0) return;
  const docs: New<Notification>[] = recipients.map((userId) => ({
    userId,
    type: message.type,
    title: message.title,
    message: message.message,
    link: message.link ?? null,
    isRead: false,
    createdAt: new Date(),
  }));
  try {
    await collections.notifications.insertMany(docs as Notification[]);
  } catch (error) {
    console.error("Could not save notification", error);
  }
}

export async function notifyAdmins(message: Message) {
  const admins = await collections.users.find({ role: "admin" }, { projection: { _id: 1 } }).toArray();
  await notify(admins.map((admin) => admin._id), message);
}
