import type { Filter, ObjectId } from "mongodb";
import { collections } from "../../config/db.js";
import type { Listing, ListingStatus, User } from "../../config/types.js";
import { badRequest, conflict, notFound } from "../../utils/errors.js";
import { contains, lookupUser, pageFacet, toPage } from "../../utils/query.js";
import { notify, notifyAdmins } from "../notifications/notifications.service.js";
import type { BrowseQuery, ListingBody, ManageQuery } from "./listings.schema.js";

/** Statuses that mean "live". The admin sets "approved"; "active" is accepted as the same thing. */
export const LIVE_STATUSES: ListingStatus[] = ["approved", "active"];

/** What the public may see. Every public query starts from this filter. */
export const PUBLIC_LISTING = { status: { $in: LIVE_STATUSES }, isHidden: false, deletedAt: null };

const SORT_STAGES = {
  newest: { createdAt: -1, _id: -1 },
  "price-asc": { price: 1, _id: -1 },
  "price-desc": { price: -1, _id: -1 },
  popular: { views: -1, _id: -1 },
} as const;

const joinCategory = [
  {
    $lookup: {
      from: "categories",
      localField: "categoryId",
      foreignField: "_id",
      as: "category",
      pipeline: [{ $project: { name: 1 } }],
    },
  },
  { $set: { category: { $ifNull: [{ $first: "$category" }, null] } } },
];

const hideInternals = { $unset: ["isHidden", "deletedAt", "reservedBy", "reservedUntil"] };

export interface ListingRow extends Listing {
  category: { _id: ObjectId; name: string } | null;
  seller: { _id: ObjectId; name: string; businessName?: string; profileImage?: string } | null;
}

/** Every word must appear somewhere in the title or the description. */
function textFilter(search: string): Filter<Listing>[] {
  return search
    .split(/\s+/)
    .slice(0, 8)
    .map((word) => ({ $or: [{ title: contains(word) }, { description: contains(word) }] }));
}

export async function browseListings(query: Partial<BrowseQuery>, extra: Filter<Listing> = {}) {
  const { page = 1, limit = 12, sort = "newest" } = query;
  const filter: Filter<Listing> = { ...PUBLIC_LISTING, ...extra };
  if (query.search) filter.$and = textFilter(query.search);
  if (query.category) filter.categoryId = query.category;
  if (query.condition) filter.condition = { $in: query.condition };
  if (query.location) filter.location = contains(query.location);
  if (query.minPrice !== undefined || query.maxPrice !== undefined) {
    filter.price = {
      ...(query.minPrice !== undefined && { $gte: query.minPrice }),
      ...(query.maxPrice !== undefined && { $lte: query.maxPrice }),
    };
  }

  const [result] = await collections.listings
    .aggregate<{ items: ListingRow[]; total: number }>([
      { $match: filter },
      { $sort: SORT_STAGES[sort] },
      ...pageFacet(page, limit, [...joinCategory, ...lookupUser("sellerId", "seller"), hideInternals]),
    ])
    .toArray();
  return toPage(result?.items ?? [], result?.total ?? 0, page, limit);
}

/** Listing table for sellers (scoped to themselves) and admins (everything). */
export async function manageListings(query: ManageQuery, scope: Filter<Listing> = {}) {
  const filter: Filter<Listing> = { deletedAt: null };
  if (query.search) filter.$and = textFilter(query.search);
  if (query.status) filter.status = query.status === "approved" ? { $in: LIVE_STATUSES } : query.status;
  if (query.category) filter.categoryId = query.category;
  if (query.sellerId) filter.sellerId = query.sellerId;
  Object.assign(filter, scope);

  const [result] = await collections.listings
    .aggregate<{ items: ListingRow[]; total: number }>([
      { $match: filter },
      { $sort: SORT_STAGES[query.sort] },
      ...pageFacet(query.page, query.limit, [...joinCategory, ...lookupUser("sellerId", "seller", ["email"])]),
    ])
    .toArray();
  return toPage(result?.items ?? [], result?.total ?? 0, query.page, query.limit);
}

export async function sellerTrust(sellerId: ObjectId) {
  const [[rating], sold] = await Promise.all([
    collections.reviews
      .aggregate<{ average: number; count: number }>([
        { $match: { sellerId } },
        { $group: { _id: null, average: { $avg: "$rating" }, count: { $sum: 1 } } },
        { $project: { _id: 0, average: { $round: ["$average", 1] }, count: 1 } },
      ])
      .toArray(),
    collections.orders.countDocuments({ sellerId, status: "delivered" }),
  ]);
  return { rating: rating?.average ?? null, reviewCount: rating?.count ?? 0, soldCount: sold };
}

/** Sold items stay viewable so links from old orders keep working. */
export async function getPublicListing(id: ObjectId) {
  const [listing] = await collections.listings
    .aggregate<ListingRow>([
      { $match: { ...PUBLIC_LISTING, _id: id, status: { $in: [...LIVE_STATUSES, "sold"] } } },
      ...joinCategory,
      ...lookupUser("sellerId", "seller", ["createdAt", "businessDescription"]),
      { $set: { isReserved: { $gt: ["$reservedUntil", "$$NOW"] } } },
      hideInternals,
    ])
    .toArray();
  if (!listing) throw notFound("Listing");
  return { ...listing, trust: await sellerTrust(listing.sellerId) };
}

export async function createListing(seller: User, body: ListingBody) {
  await assertActiveCategory(body.categoryId);
  const now = new Date();
  const { insertedId } = await collections.listings.insertOne({
    ...body,
    sellerId: seller._id,
    status: "pending",
    isFeatured: false,
    views: 0,
    isHidden: false,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  } as Listing);
  await notifyAdmins({
    type: "listing",
    title: "New listing to review",
    message: `${seller.businessName || seller.name} submitted "${body.title}".`,
    link: "/dashboard/admin/listings?status=pending",
  });
  return insertedId;
}

export async function updateListing(seller: User, id: ObjectId, body: ListingBody) {
  const listing = await getOwnListing(seller, id);
  await assertCanChange(listing);
  if (!listing.categoryId.equals(body.categoryId)) await assertActiveCategory(body.categoryId);

  // A price or location change is not a new product. Anything a buyer relies on goes back to review.
  const contentChanged =
    listing.title !== body.title ||
    listing.description !== body.description ||
    listing.condition !== body.condition ||
    !listing.categoryId.equals(body.categoryId) ||
    listing.images.join() !== body.images.join();
  const status: ListingStatus = LIVE_STATUSES.includes(listing.status) && !contentChanged ? listing.status : "pending";

  const { matchedCount } = await collections.listings.updateOne(
    { _id: id, sellerId: seller._id, status: listing.status, $or: notReserved() },
    { $set: { ...body, status, rejectionReason: null, updatedAt: new Date() } },
  );
  if (!matchedCount) throw conflict("This listing just changed. Reload the page and try again.");

  if (LIVE_STATUSES.includes(status) && body.price < listing.price) {
    const watchers = await collections.users.find({ wishlist: id }, { projection: { _id: 1 } }).toArray();
    await notify(
      watchers.map((watcher) => watcher._id),
      {
        type: "price-drop",
        title: "Price drop on a saved item",
        message: `"${body.title}" is now ৳${body.price.toLocaleString("en-US")}, down from ৳${listing.price.toLocaleString("en-US")}.`,
        link: `/listings/${id}`,
      },
    );
  }
  return status;
}

export async function deleteListing(id: ObjectId, seller?: User) {
  const listing = seller ? await getOwnListing(seller, id) : await getManagedListing(id);
  if (isReserved(listing)) throw conflict("A buyer is paying for this item right now. Try again in a few minutes.");
  await collections.listings.updateOne({ _id: id }, { $set: { deletedAt: new Date(), isFeatured: false } });
  return listing;
}

export async function getOwnListing(seller: User, id: ObjectId) {
  const listing = await collections.listings.findOne({ _id: id, sellerId: seller._id, deletedAt: null });
  if (!listing) throw notFound("Listing");
  return listing;
}

export async function getManagedListing(id: ObjectId) {
  const listing = await collections.listings.findOne({ _id: id, deletedAt: null });
  if (!listing) throw notFound("Listing");
  return listing;
}

const isReserved = (listing: Listing) => Boolean(listing.reservedUntil && listing.reservedUntil > new Date());

/** $or branches matching listings nobody else is paying for. Pass an order to also match its own hold. */
export const notReserved = (orderId?: ObjectId): Filter<Listing>[] => [
  { reservedUntil: null },
  { reservedUntil: { $lte: new Date() } },
  ...(orderId ? [{ reservedBy: orderId }] : []),
];

async function assertCanChange(listing: Listing) {
  if (listing.status === "sold") throw conflict("This item has been sold, so it can no longer be edited.");
  if (isReserved(listing)) throw conflict("A buyer is paying for this item right now. Try again in a few minutes.");
}

async function assertActiveCategory(id: ObjectId) {
  if (!(await collections.categories.findOne({ _id: id, isActive: true }))) throw badRequest("Choose a valid category.");
}
