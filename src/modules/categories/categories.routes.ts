import { Router } from "express";
import { z } from "zod";
import { collections } from "../../config/db.js";
import type { Category } from "../../config/types.js";
import { adminOnly } from "../../middleware/auth.js";
import { conflict, notFound } from "../../utils/errors.js";
import { idParams } from "../../utils/query.js";
import { PUBLIC_LISTING } from "../listings/listings.service.js";
import { imageUrl } from "../uploads/uploads.routes.js";

export const categoriesRouter = Router();

const categoryBody = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters.").max(40),
  description: z.string().trim().min(10, "Description must be at least 10 characters.").max(200),
  image: imageUrl,
  isActive: z.boolean().default(true),
});

const withListingCount = (listingFilter: object) => [
  {
    $lookup: {
      from: "listings",
      localField: "_id",
      foreignField: "categoryId",
      as: "counts",
      pipeline: [{ $match: listingFilter }, { $count: "total" }],
    },
  },
  { $set: { listingCount: { $ifNull: [{ $first: "$counts.total" }, 0] } } },
  { $unset: "counts" },
];

categoriesRouter.get("/", async (_req, res) => {
  res.json(
    await collections.categories
      .aggregate([{ $match: { isActive: true } }, ...withListingCount(PUBLIC_LISTING), { $sort: { listingCount: -1, name: 1 } }])
      .toArray(),
  );
});

categoriesRouter.get("/manage", ...adminOnly, async (_req, res) => {
  res.json(await collections.categories.aggregate([...withListingCount({}), { $sort: { name: 1 } }]).toArray());
});

categoriesRouter.get("/:id", async (req, res) => {
  const category = await collections.categories.findOne({ _id: idParams.parse(req.params).id, isActive: true });
  if (!category) throw notFound("Category");
  res.json(category);
});

categoriesRouter.post("/", ...adminOnly, async (req, res) => {
  const body = categoryBody.parse(req.body);
  await assertNameIsFree(body.name);
  const { insertedId } = await collections.categories.insertOne({ ...body, createdAt: new Date() } as Category);
  res.status(201).json({ _id: insertedId });
});

categoriesRouter.patch("/:id", ...adminOnly, async (req, res) => {
  const { id } = idParams.parse(req.params);
  const body = categoryBody.parse(req.body);
  await assertNameIsFree(body.name, id);
  const { matchedCount } = await collections.categories.updateOne({ _id: id }, { $set: body });
  if (!matchedCount) throw notFound("Category");
  res.json({ message: "Category updated." });
});

categoriesRouter.delete("/:id", ...adminOnly, async (req, res) => {
  const { id } = idParams.parse(req.params);
  // Deleted listings count too: past orders still point at them.
  if (await collections.listings.findOne({ categoryId: id }, { projection: { _id: 1 } })) {
    throw conflict("This category has listings attached. Deactivate it instead.");
  }
  const { deletedCount } = await collections.categories.deleteOne({ _id: id });
  if (!deletedCount) throw notFound("Category");
  res.json({ message: "Category deleted." });
});

async function assertNameIsFree(name: string, exceptId?: Category["_id"]) {
  const existing = await collections.categories.findOne({ name }, { collation: { locale: "en", strength: 2 } });
  if (existing && !(exceptId && existing._id.equals(exceptId))) throw conflict("A category with this name already exists.");
}
