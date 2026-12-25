import { Router } from "express";
import { ObjectId, type Filter } from "mongodb";
import { z } from "zod";
import { collections } from "../../config/db.js";
import type { User } from "../../config/types.js";
import { adminOnly, currentUser, requireAuth, shopperOnly } from "../../middleware/auth.js";
import { conflict, notFound } from "../../utils/errors.js";
import { contains, idParams, objectId, optionalText, pageFacet, pagination, toPage } from "../../utils/query.js";
import { PUBLIC_LISTING, browseListings, sellerTrust } from "../listings/listings.service.js";
import { notify } from "../notifications/notifications.service.js";
import { phone } from "../orders/orders.schema.js";
import { businessFields } from "../seller-applications/applications.routes.js";
import { imageUrl } from "../uploads/uploads.routes.js";

export const usersRouter = Router();

// Only these fields can be changed by the account owner. Anything else in the body is dropped.
const profileBody = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters.").max(60).optional(),
  profileImage: imageUrl.optional(),
  phone: z.union([z.literal(""), phone]).optional(),
  address: z.string().trim().max(200).optional(),
});
const sellerProfileBody = profileBody.extend({
  businessName: businessFields.businessName.optional(),
  businessDescription: businessFields.businessDescription.optional(),
});

usersRouter.get("/me", requireAuth, (req, res) => {
  res.json(currentUser(req));
});

usersRouter.patch("/me", requireAuth, async (req, res) => {
  const user = currentUser(req);
  const changes = (user.role === "seller" ? sellerProfileBody : profileBody).parse(req.body);
  const updated = await collections.users.findOneAndUpdate(
    { _id: user._id },
    { $set: { ...changes, updatedAt: new Date() } },
    { returnDocument: "after", ignoreUndefined: true },
  );
  res.json(updated);
});

usersRouter.get("/me/wishlist", ...shopperOnly, async (req, res) => {
  const ids = currentUser(req).wishlist ?? [];
  const { page } = z.object(pagination).parse(req.query);
  res.json(await browseListings({ page, limit: 12 }, { _id: { $in: ids } }));
});

usersRouter.put("/me/wishlist/:id", ...shopperOnly, async (req, res) => {
  const { id } = idParams.parse(req.params);
  if (!(await collections.listings.findOne({ ...PUBLIC_LISTING, _id: id }))) throw notFound("Listing");
  await collections.users.updateOne({ _id: currentUser(req)._id }, { $addToSet: { wishlist: id } });
  res.json({ message: "Saved to your wishlist." });
});

usersRouter.delete("/me/wishlist/:id", ...shopperOnly, async (req, res) => {
  await collections.users.updateOne({ _id: currentUser(req)._id }, { $pull: { wishlist: idParams.parse(req.params).id } });
  res.json({ message: "Removed from your wishlist." });
});

// Admin
const manageQuery = z.object({
  role: z.enum(["user", "seller"]),
  sellerStatus: optionalText.pipe(z.enum(["pending", "approved", "rejected"]).optional()),
  search: optionalText,
  ...pagination,
});

usersRouter.get("/manage", ...adminOnly, async (req, res) => {
  const query = manageQuery.parse(req.query);
  const filter: Filter<User> = { role: query.role };
  if (query.sellerStatus) filter.sellerStatus = query.sellerStatus;
  if (query.search) {
    const text = contains(query.search);
    filter.$or = [{ name: text }, { email: text }, { businessName: text }];
  }
  const total = (from: string, foreignField: string, as: string) => [
    { $lookup: { from, localField: "_id", foreignField, as, pipeline: [{ $count: "total" }] } },
    { $set: { [as]: { $ifNull: [{ $first: `$${as}.total` }, 0] } } },
  ];
  const [result] = await collections.users
    .aggregate<{ items: User[]; total: number }>([
      { $match: filter },
      { $sort: { createdAt: -1, _id: -1 } },
      ...pageFacet(query.page, query.limit, [
        ...total("orders", query.role === "seller" ? "sellerId" : "buyerId", "orderCount"),
        ...total("listings", "sellerId", "listingCount"),
        { $unset: "wishlist" },
      ]),
    ])
    .toArray();
  res.json(toPage(result?.items ?? [], result?.total ?? 0, query.page, query.limit));
});

usersRouter.get("/manage/:id", ...adminOnly, async (req, res) => {
  const { id } = idParams.parse(req.params);
  const user = await findManageableUser(id);
  const recent = (filter: object) => collections.orders.find(filter).sort({ createdAt: -1 }).limit(10).toArray();
  const isSeller = user.role === "seller";
  const [orders, sales, listings, trust, application] = await Promise.all([
    recent({ buyerId: id }),
    isSeller ? recent({ sellerId: id, paymentStatus: { $in: ["paid", "refunded"] } }) : [],
    isSeller ? collections.listings.find({ sellerId: id, deletedAt: null }).sort({ createdAt: -1 }).limit(20).toArray() : [],
    isSeller ? sellerTrust(id) : null,
    collections.sellerApplications.findOne({ userId: id }, { sort: { createdAt: -1 } }),
  ]);
  res.json({ user, orders, sales, listings, trust, application });
});

usersRouter.patch("/manage/:id/ban", ...adminOnly, async (req, res) => {
  const { id } = idParams.parse(req.params);
  const { isBanned } = z.object({ isBanned: z.boolean() }).parse(req.body);
  const user = await findManageableUser(id);

  await collections.users.updateOne({ _id: id }, { $set: { isBanned, updatedAt: new Date() } });
  await collections.listings.updateMany({ sellerId: id }, { $set: { isHidden: isBanned || Boolean(user.isSuspended) } });
  // Log a banned user out everywhere. The auth middleware rejects any token they still hold.
  if (isBanned) await collections.sessions.deleteMany({ userId: id });
  res.json({ message: isBanned ? "Account banned." : "Account unbanned." });
});

usersRouter.patch("/manage/:id/suspend", ...adminOnly, async (req, res) => {
  const { id } = idParams.parse(req.params);
  const { isSuspended } = z.object({ isSuspended: z.boolean() }).parse(req.body);
  const user = await findManageableUser(id);
  if (user.role !== "seller" || user.sellerStatus !== "approved") throw conflict("Only approved sellers can be suspended.");

  await collections.users.updateOne({ _id: id }, { $set: { isSuspended, updatedAt: new Date() } });
  await collections.listings.updateMany({ sellerId: id }, { $set: { isHidden: isSuspended || Boolean(user.isBanned) } });
  await notify(id, {
    type: "account",
    title: isSuspended ? "Seller account suspended" : "Seller account restored",
    message: isSuspended
      ? "Your listings are hidden and you cannot create new ones. You can still complete existing sales."
      : "Your listings are visible again.",
    link: "/dashboard/seller",
  });
  res.json({ message: isSuspended ? "Seller suspended." : "Seller restored." });
});

usersRouter.patch("/manage/:id/promote", ...adminOnly, async (req, res) => {
  const { id } = z.object({ id: objectId }).parse(req.params);
  const user = await findManageableUser(id);
  const { matchedCount } = await collections.users.updateOne(
    { _id: id, role: "user" },
    {
      $set: {
        role: "seller",
        sellerStatus: "approved",
        businessName: user.businessName || user.name,
        updatedAt: new Date(),
      },
    },
  );
  if (!matchedCount) throw conflict("Only buyer accounts can be promoted.");
  await collections.sellerApplications.updateMany(
    { userId: id, status: "pending" },
    { $set: { status: "approved", reviewedBy: currentUser(req)._id, reviewedAt: new Date() } },
  );
  await notify(id, {
    type: "application",
    title: "You are now a verified seller",
    message: "An admin upgraded your account. You can start listing items right away.",
    link: "/dashboard/seller",
  });
  res.json({ message: "User promoted to seller." });
});

async function findManageableUser(id: ObjectId) {
  const user = await collections.users.findOne({ _id: id, role: { $ne: "admin" } });
  if (!user) throw notFound("User");
  return user;
}
