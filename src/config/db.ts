import { MongoClient, type ClientSession, type Document, type ObjectId, type OptionalId } from "mongodb";
import { env } from "./env.js";
import type {
  Category,
  Listing,
  Notification,
  Order,
  Payment,
  Review,
  SellerApplication,
  Upload,
  User,
} from "./types.js";

export const client = new MongoClient(env.MONGODB_URI, { maxPoolSize: 10, serverSelectionTimeoutMS: 8000 });
const db = client.db(env.MONGODB_DB);

export const collections = {
  users: db.collection<User>("users"),
  categories: db.collection<Category>("categories"),
  listings: db.collection<Listing>("listings"),
  orders: db.collection<Order>("orders"),
  payments: db.collection<Payment>("payments"),
  reviews: db.collection<Review>("reviews"),
  notifications: db.collection<Notification>("notifications"),
  sellerApplications: db.collection<SellerApplication>("sellerApplications"),
  uploads: db.collection<Upload>("uploads"),
  /** Owned by Better Auth in the Next.js app. Touched here only to end sessions of banned users. */
  sessions: db.collection<Document & { userId: ObjectId }>("sessions"),
};

export type New<T> = OptionalId<T & { _id: ObjectId }>;

/** The unique indexes are what finally stop duplicate payments, reviews and accounts. */
export async function ensureIndexes() {
  await Promise.all([
    collections.users.createIndex({ email: 1 }, { unique: true }),
    collections.categories.createIndex({ name: 1 }, { unique: true, collation: { locale: "en", strength: 2 } }),
    collections.listings.createIndex({ status: 1, categoryId: 1, price: 1 }),
    collections.listings.createIndex({ status: 1, createdAt: -1 }),
    collections.listings.createIndex({ sellerId: 1, createdAt: -1 }),
    collections.orders.createIndex({ orderNumber: 1 }, { unique: true }),
    collections.orders.createIndex({ buyerId: 1, createdAt: -1 }),
    collections.orders.createIndex({ sellerId: 1, createdAt: -1 }),
    collections.orders.createIndex({ listingId: 1 }),
    collections.payments.createIndex({ transactionId: 1 }, { unique: true }),
    collections.payments.createIndex(
      { orderId: 1 },
      { name: "one_paid_payment_per_order", unique: true, partialFilterExpression: { status: "paid" } },
    ),
    collections.reviews.createIndex({ orderId: 1 }, { unique: true }),
    collections.reviews.createIndex({ sellerId: 1, createdAt: -1 }),
    collections.notifications.createIndex({ userId: 1, createdAt: -1 }),
    collections.sellerApplications.createIndex({ userId: 1, createdAt: -1 }),
    collections.sellerApplications.createIndex(
      { userId: 1 },
      { name: "one_pending_application_per_user", unique: true, partialFilterExpression: { status: "pending" } },
    ),
  ]);
}

export function inTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
  return client.withSession((session) => session.withTransaction(() => work(session)));
}
