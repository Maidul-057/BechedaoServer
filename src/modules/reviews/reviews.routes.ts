import { Router } from "express";
import type { Filter } from "mongodb";
import { z } from "zod";
import { collections } from "../../config/db.js";
import type { Review } from "../../config/types.js";
import { adminOnly, currentUser, sellerOnly, shopperOnly } from "../../middleware/auth.js";
import { conflict, notFound } from "../../utils/errors.js";
import { idParams, lookupUser, objectId, pageFacet, pagination, toPage } from "../../utils/query.js";
import { notify } from "../notifications/notifications.service.js";

export const reviewsRouter = Router();

const listQuery = z.object({ ...pagination, rating: z.coerce.number().int().min(1).max(5).optional().catch(undefined) });

async function listReviews(query: z.infer<typeof listQuery>, scope: Filter<Review>) {
  const [result] = await collections.reviews
    .aggregate<{ items: unknown[]; total: number }>([
      { $match: { ...(query.rating && { rating: query.rating }), ...scope } },
      { $sort: { createdAt: -1, _id: -1 } },
      ...pageFacet(query.page, query.limit, [
        ...lookupUser("reviewerId", "reviewer"),
        ...lookupUser("sellerId", "seller"),
        {
          $lookup: {
            from: "orders",
            localField: "orderId",
            foreignField: "_id",
            as: "order",
            pipeline: [{ $project: { orderNumber: 1, title: "$listingSnapshot.title", image: "$listingSnapshot.image" } }],
          },
        },
        { $set: { order: { $first: "$order" } } },
      ]),
    ])
    .toArray();
  return toPage(result?.items ?? [], result?.total ?? 0, query.page, query.limit);
}

reviewsRouter.post("/", ...shopperOnly, async (req, res) => {
  const user = currentUser(req);
  const { orderId, rating, comment } = z
    .object({
      orderId: objectId,
      rating: z.number("Choose a rating.").int().min(1, "Choose a rating.").max(5),
      comment: z.string().trim().min(10, "Write at least 10 characters.").max(600),
    })
    .parse(req.body);

  const order = await collections.orders.findOne({ _id: orderId, buyerId: user._id });
  if (!order) throw notFound("Order");
  if (order.status !== "delivered") throw conflict("You can review an order once it has been delivered.");
  if (await collections.reviews.findOne({ orderId })) throw conflict("You have already reviewed this order.");

  // Two requests at once would both pass the check above. The unique index on orderId stops the second.
  await collections.reviews.insertOne({
    orderId,
    reviewerId: user._id,
    sellerId: order.sellerId,
    listingId: order.listingId,
    rating,
    comment,
    createdAt: new Date(),
  } as Review);
  await notify(order.sellerId, {
    type: "order",
    title: `New ${rating}-star review`,
    message: `${user.name} reviewed "${order.listingSnapshot.title}".`,
    link: "/dashboard/seller/reviews",
  });
  res.status(201).json({ message: "Review posted." });
});

reviewsRouter.get("/testimonials", async (_req, res) => {
  const { items } = await listReviews({ page: 1, limit: 6 }, { rating: { $gte: 4 } });
  res.json(items);
});

reviewsRouter.get("/seller/:id", async (req, res) => {
  res.json(await listReviews(listQuery.parse(req.query), { sellerId: idParams.parse(req.params).id }));
});

reviewsRouter.get("/mine", ...shopperOnly, async (req, res) => {
  res.json(await listReviews(listQuery.parse(req.query), { reviewerId: currentUser(req)._id }));
});

reviewsRouter.get("/received", ...sellerOnly, async (req, res) => {
  res.json(await listReviews(listQuery.parse(req.query), { sellerId: currentUser(req)._id }));
});

reviewsRouter.get("/manage", ...adminOnly, async (req, res) => {
  res.json(await listReviews(listQuery.parse(req.query), {}));
});

reviewsRouter.delete("/manage/:id", ...adminOnly, async (req, res) => {
  const { deletedCount } = await collections.reviews.deleteOne({ _id: idParams.parse(req.params).id });
  if (!deletedCount) throw notFound("Review");
  res.json({ message: "Review removed." });
});
