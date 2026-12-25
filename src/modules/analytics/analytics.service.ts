import type { Collection, Document, ObjectId } from "mongodb";
import { collections } from "../../config/db.js";
import { LIVE_STATUSES } from "../listings/listings.service.js";

const TIMEZONE = "Asia/Dhaka";
const MONTHS = 6;

const monthOf = (field: string) => ({ $dateToString: { format: "%Y-%m", date: field, timezone: TIMEZONE } });

/** The last six months as "2026-07" … "2026-12", so quiet months show as zero instead of vanishing. */
function recentMonths() {
  const [year, month] = new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE, year: "numeric", month: "2-digit" })
    .format(new Date())
    .split("-")
    .map(Number) as [number, number];
  return Array.from({ length: MONTHS }, (_, i) => new Date(Date.UTC(year, month - MONTHS + i, 1)).toISOString().slice(0, 7));
}

async function monthly<T extends Document>(
  collection: Collection<T>,
  match: Document,
  measures: Record<string, Document>,
  dateField = "createdAt",
) {
  const months = recentMonths();
  const rows = await collection
    .aggregate<Document>([
      { $match: { ...match, [dateField]: { $gte: new Date(`${months[0]}-01T00:00:00+06:00`) } } },
      { $group: { _id: monthOf(`$${dateField}`), ...measures } },
      { $sort: { _id: 1 } },
    ])
    .toArray();
  const byMonth = new Map(rows.map((row) => [row._id, row]));
  return months.map((month) => ({
    month,
    ...Object.fromEntries(Object.keys(measures).map((key) => [key, (byMonth.get(month)?.[key] as number) ?? 0])),
  }));
}

const count = { $sum: 1 };
const sumWhen = (condition: Document, value: unknown = 1) => ({ $sum: { $cond: [condition, value, 0] } });
const isPaid = { $eq: ["$paymentStatus", "paid"] };

async function listingStatusCounts(match: Document) {
  const [row] = await collections.listings
    .aggregate<{ total: number; active: number; pending: number; sold: number; rejected: number }>([
      { $match: { deletedAt: null, ...match } },
      {
        $group: {
          _id: null,
          total: count,
          active: sumWhen({ $in: ["$status", LIVE_STATUSES] }),
          pending: sumWhen({ $eq: ["$status", "pending"] }),
          sold: sumWhen({ $eq: ["$status", "sold"] }),
          rejected: sumWhen({ $eq: ["$status", "rejected"] }),
        },
      },
      { $project: { _id: 0 } },
    ])
    .toArray();
  return row ?? { total: 0, active: 0, pending: 0, sold: 0, rejected: 0 };
}

const recentOrders = (match: Document) =>
  collections.orders
    .aggregate([
      { $match: match },
      { $sort: { createdAt: -1 } },
      { $limit: 5 },
      { $project: { orderNumber: 1, listingSnapshot: 1, amount: 1, status: 1, paymentStatus: 1, createdAt: 1 } },
    ])
    .toArray();

export async function userOverview(userId: ObjectId) {
  const [[totals], [wishlist], orders, reviews, monthlySpending] = await Promise.all([
    collections.orders
      .aggregate<{ orders: number; spent: number }>([
        { $match: { buyerId: userId } },
        { $group: { _id: null, orders: count, spent: sumWhen(isPaid, "$amount") } },
        { $project: { _id: 0 } },
      ])
      .toArray(),
    collections.users
      .aggregate<{ count: number }>([
        { $match: { _id: userId } },
        { $project: { _id: 0, count: { $size: { $ifNull: ["$wishlist", []] } } } },
      ])
      .toArray(),
    recentOrders({ buyerId: userId }),
    collections.reviews
      .aggregate([
        { $match: { reviewerId: userId } },
        { $sort: { createdAt: -1 } },
        { $limit: 3 },
        { $lookup: { from: "orders", localField: "orderId", foreignField: "_id", as: "order" } },
        { $project: { rating: 1, comment: 1, createdAt: 1, title: { $first: "$order.listingSnapshot.title" } } },
      ])
      .toArray(),
    monthly(collections.orders, { buyerId: userId, paymentStatus: "paid" }, { spent: { $sum: "$amount" } }),
  ]);
  return {
    totalOrders: totals?.orders ?? 0,
    totalSpent: totals?.spent ?? 0,
    wishlistCount: wishlist?.count ?? 0,
    recentOrders: orders,
    recentReviews: reviews,
    monthlySpending,
  };
}

export async function sellerOverview(sellerId: ObjectId) {
  const received = { sellerId, paymentStatus: { $in: ["paid", "refunded"] } };
  const [listings, [totals], orders, monthlySales] = await Promise.all([
    listingStatusCounts({ sellerId }),
    collections.orders
      .aggregate<{ orders: number; revenue: number; pendingShipments: number }>([
        { $match: received },
        {
          $group: {
            _id: null,
            orders: count,
            revenue: sumWhen(isPaid, "$amount"),
            pendingShipments: sumWhen({ $eq: ["$status", "confirmed"] }),
          },
        },
        { $project: { _id: 0 } },
      ])
      .toArray(),
    recentOrders(received),
    monthly(collections.orders, received, { orders: count, revenue: sumWhen(isPaid, "$amount") }),
  ]);
  return {
    listings,
    totalOrders: totals?.orders ?? 0,
    totalRevenue: totals?.revenue ?? 0,
    pendingShipments: totals?.pendingShipments ?? 0,
    recentOrders: orders,
    monthlySales,
  };
}

export async function adminOverview() {
  const [[people], listings, [orders], listingTrend, orderTrend, categories, topSellers, applications, applicationTrend] =
    await Promise.all([
      collections.users
        .aggregate<Record<"users" | "pendingSellers" | "approvedSellers", number>>([
          {
            $group: {
              _id: null,
              users: sumWhen({ $eq: ["$role", "user"] }),
              pendingSellers: sumWhen({ $and: [{ $eq: ["$role", "seller"] }, { $eq: ["$sellerStatus", "pending"] }] }),
              approvedSellers: sumWhen({ $and: [{ $eq: ["$role", "seller"] }, { $eq: ["$sellerStatus", "approved"] }] }),
            },
          },
          { $project: { _id: 0 } },
        ])
        .toArray(),
      listingStatusCounts({}),
      collections.orders
        .aggregate<{ total: number; revenue: number; refundRequests: number }>([
          {
            $group: {
              _id: null,
              total: count,
              revenue: sumWhen(isPaid, "$amount"),
              refundRequests: sumWhen({ $eq: ["$refundRequest.status", "requested"] }),
            },
          },
          { $project: { _id: 0 } },
        ])
        .toArray(),
      monthly(collections.listings, {}, { listings: count }),
      monthly(collections.orders, {}, { orders: count, revenue: sumWhen(isPaid, "$amount") }),
      collections.listings
        .aggregate([
          { $match: { deletedAt: null } },
          { $group: { _id: "$categoryId", listings: count } },
          { $lookup: { from: "categories", localField: "_id", foreignField: "_id", as: "category" } },
          { $project: { listings: 1, name: { $first: "$category.name" } } },
          { $sort: { listings: -1, name: 1 } },
          { $limit: 6 },
        ])
        .toArray(),
      // Listings, orders and revenue per seller.
      collections.users
        .aggregate([
          { $match: { role: "seller", sellerStatus: "approved" } },
          {
            $lookup: {
              from: "orders",
              localField: "_id",
              foreignField: "sellerId",
              as: "sales",
              pipeline: [
                { $match: { paymentStatus: "paid" } },
                { $group: { _id: null, orders: count, revenue: { $sum: "$amount" } } },
              ],
            },
          },
          {
            $lookup: {
              from: "listings",
              localField: "_id",
              foreignField: "sellerId",
              as: "listings",
              pipeline: [{ $match: { deletedAt: null } }, { $count: "total" }],
            },
          },
          {
            $project: {
              name: { $ifNull: ["$businessName", "$name"] },
              listings: { $ifNull: [{ $first: "$listings.total" }, 0] },
              orders: { $ifNull: [{ $first: "$sales.orders" }, 0] },
              revenue: { $ifNull: [{ $first: "$sales.revenue" }, 0] },
            },
          },
          { $sort: { revenue: -1, listings: -1 } },
          { $limit: 6 },
        ])
        .toArray(),
      collections.sellerApplications
        .aggregate<{ _id: string; total: number }>([{ $group: { _id: "$status", total: count } }])
        .toArray(),
      monthly(
        collections.sellerApplications,
        { status: { $ne: "pending" } },
        { approved: sumWhen({ $eq: ["$status", "approved"] }), rejected: sumWhen({ $eq: ["$status", "rejected"] }) },
        "reviewedAt",
      ),
    ]);

  return {
    totalUsers: people?.users ?? 0,
    sellers: { pending: people?.pendingSellers ?? 0, approved: people?.approvedSellers ?? 0 },
    listings,
    totalOrders: orders?.total ?? 0,
    totalRevenue: orders?.revenue ?? 0,
    refundRequests: orders?.refundRequests ?? 0,
    trends: listingTrend.map((row, i) => ({ ...row, ...orderTrend[i] })),
    popularCategories: categories,
    topSellers,
    applications: Object.fromEntries(applications.map((row) => [row._id, row.total])),
    applicationTrend,
  };
}
