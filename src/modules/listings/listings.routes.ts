import { Router } from "express";
import { z } from "zod";
import { collections } from "../../config/db.js";
import { adminOnly, currentUser, requireActiveSeller, sellerOnly } from "../../middleware/auth.js";
import { conflict } from "../../utils/errors.js";
import { idParams } from "../../utils/query.js";
import { notify } from "../notifications/notifications.service.js";
import { browseQuery, listingBody, manageQuery } from "./listings.schema.js";
import * as service from "./listings.service.js";

export const listingsRouter = Router();

// Public
listingsRouter.get("/", async (req, res) => {
  res.json(await service.browseListings(browseQuery.parse(req.query)));
});

listingsRouter.get("/featured", async (_req, res) => {
  const { items } = await service.browseListings({ limit: 8 }, { isFeatured: true });
  res.json(items);
});

// Seller
listingsRouter.get("/mine", ...sellerOnly, async (req, res) => {
  res.json(await service.manageListings(manageQuery.parse(req.query), { sellerId: currentUser(req)._id }));
});

listingsRouter.get("/mine/:id", ...sellerOnly, async (req, res) => {
  res.json(await service.getOwnListing(currentUser(req), idParams.parse(req.params).id));
});

listingsRouter.post("/", ...sellerOnly, requireActiveSeller, async (req, res) => {
  const id = await service.createListing(currentUser(req), listingBody.parse(req.body));
  res.status(201).json({ _id: id });
});

listingsRouter.patch("/mine/:id", ...sellerOnly, requireActiveSeller, async (req, res) => {
  const status = await service.updateListing(currentUser(req), idParams.parse(req.params).id, listingBody.parse(req.body));
  res.json({ status });
});

listingsRouter.delete("/mine/:id", ...sellerOnly, async (req, res) => {
  await service.deleteListing(idParams.parse(req.params).id, currentUser(req));
  res.json({ message: "Listing deleted." });
});

// Admin
listingsRouter.get("/manage", ...adminOnly, async (req, res) => {
  res.json(await service.manageListings(manageQuery.parse(req.query)));
});

listingsRouter.patch("/manage/:id/review", ...adminOnly, async (req, res) => {
  const { id } = idParams.parse(req.params);
  const { decision, reason } = z
    .object({ decision: z.enum(["approved", "rejected"]), reason: z.string().trim().max(300).optional() })
    .parse(req.body);

  const listing = await service.getManagedListing(id);
  const { matchedCount } = await collections.listings.updateOne(
    { _id: id, status: "pending", deletedAt: null },
    { $set: { status: decision, rejectionReason: decision === "rejected" ? reason || null : null, updatedAt: new Date() } },
  );
  if (!matchedCount) throw conflict("Only pending listings can be reviewed.");

  await notify(listing.sellerId, {
    type: "listing",
    title: decision === "approved" ? "Listing approved" : "Listing rejected",
    message:
      decision === "approved"
        ? `"${listing.title}" is now live on the marketplace.`
        : `"${listing.title}" was not approved.${reason ? ` Reason: ${reason}` : " Edit it and submit again."}`,
    link: "/dashboard/seller/listings",
  });
  res.json({ message: `Listing ${decision}.` });
});

listingsRouter.patch("/manage/:id/feature", ...adminOnly, async (req, res) => {
  const { isFeatured } = z.object({ isFeatured: z.boolean() }).parse(req.body);
  const { matchedCount } = await collections.listings.updateOne(
    { _id: idParams.parse(req.params).id, deletedAt: null, status: { $in: service.LIVE_STATUSES } },
    { $set: { isFeatured } },
  );
  if (!matchedCount) throw conflict("Only live listings can be featured.");
  res.json({ message: isFeatured ? "Listing featured." : "Listing removed from featured." });
});

listingsRouter.delete("/manage/:id", ...adminOnly, async (req, res) => {
  const listing = await service.deleteListing(idParams.parse(req.params).id);
  await notify(listing.sellerId, {
    type: "listing",
    title: "Listing removed",
    message: `An admin removed "${listing.title}" from the marketplace.`,
    link: "/dashboard/seller/listings",
  });
  res.json({ message: "Listing removed." });
});

// Kept last so it does not shadow the named routes above.
listingsRouter.get("/:id", async (req, res) => {
  res.json(await service.getPublicListing(idParams.parse(req.params).id));
});

listingsRouter.post("/:id/view", async (req, res) => {
  await collections.listings.updateOne({ _id: idParams.parse(req.params).id, ...service.PUBLIC_LISTING }, { $inc: { views: 1 } });
  res.status(204).end();
});
