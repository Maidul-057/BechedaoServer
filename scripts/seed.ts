/**
 * Fills an empty database with demo data.
 *   npm run seed            refuses to run if the database already has users
 *   npm run seed -- --reset deletes everything in MONGODB_DB first
 */
import { hashPassword } from "better-auth/crypto";
import { ObjectId } from "mongodb";
import { client, collections, ensureIndexes } from "../src/config/db.js";
import { env } from "../src/config/env.js";
import type {
  Category,
  Listing,
  Notification,
  Order,
  OrderPaymentStatus,
  OrderStatus,
  Payment,
  Review,
  SellerApplication,
  User,
} from "../src/config/types.js";
import { newOrderNumber } from "../src/modules/orders/orders.service.js";
import { categories, listings, photo, reviewTexts } from "./seed-data.js";

const DAY = 86_400_000;
const now = Date.now();
const daysAgo = (days: number) => new Date(now - days * DAY);
const db = client.db(env.MONGODB_DB);

async function main() {
  if (process.argv.includes("--reset")) {
    await db.dropDatabase();
    console.log(`Cleared database "${env.MONGODB_DB}".`);
  } else if (await collections.users.findOne({})) {
    throw new Error(`Database "${env.MONGODB_DB}" already has users. Run "npm run seed -- --reset" to wipe and reseed it.`);
  }
  await ensureIndexes();

  // People
  const person = (name: string, email: string, days: number, extra: Partial<User> = {}): User => ({
    _id: new ObjectId(),
    name,
    email,
    emailVerified: false,
    profileImage: null,
    phone: null,
    address: null,
    role: "user",
    sellerStatus: null,
    isBanned: false,
    wishlist: [],
    createdAt: daysAgo(days),
    updatedAt: daysAgo(days),
    ...extra,
  });
  const seller = (name: string, email: string, days: number, businessName: string, businessDescription: string, phone: string) =>
    person(name, email, days, { role: "seller", sellerStatus: "approved", businessName, businessDescription, phone });

  const admin = person("Bechedaw Admin", "admin@bechedaw.com", 200, { role: "admin" });
  const sellers = [
    seller("Tanvir Rahman", "seller@bechedaw.com", 190, "Tanvir's Second Life", "Tested gadgets, furniture and bikes from homes around Dhaka. Every item is cleaned and checked before listing.", "01711000001"),
    seller("Nusrat Jahan", "nusrat@bechedaw.com", 175, "Port City Pre-Loved", "Family-run shop in Chattogram for home goods and electronics with plenty of life left in them.", "01811000002"),
    seller("Arif Chowdhury", "arif@bechedaw.com", 160, "Surma Finds", "Cameras, books and everyday things from Sylhet, described honestly and packed well.", "01911000003"),
  ];
  const buyers = [
    person("Sadia Islam", "buyer@bechedaw.com", 170, { phone: "01611000004", address: "House 12, Road 5, Dhanmondi, Dhaka" }),
    person("Rakib Hasan", "rakib@bechedaw.com", 150),
    person("Farhana Akter", "farhana@bechedaw.com", 120),
    person("Imran Hossain", "imran@bechedaw.com", 80),
  ];
  const pendingSeller = person("Mitu Das", "pending@bechedaw.com", 3, {
    role: "seller",
    sellerStatus: "pending",
    businessName: "Mitu's Closet",
    businessDescription: "Gently worn sarees, bags and shoes from my own wardrobe and my sisters'.",
  });
  const users = [admin, ...sellers, ...buyers, pendingSeller];
  await collections.users.insertMany(users);

  // Better Auth keeps passwords in its own "accounts" collection.
  const passwords: Record<string, string> = { admin: "Admin123", seller: "Seller123", user: "Buyer123" };
  await db.collection("accounts").insertMany(
    await Promise.all(
      users.map(async (user) => ({
        accountId: user._id.toString(),
        providerId: "credential",
        userId: user._id,
        password: await hashPassword(passwords[user.role]!),
        createdAt: user.createdAt,
        updatedAt: user.createdAt,
      })),
    ),
  );

  const application = (user: User, status: SellerApplication["status"], days: number): SellerApplication => ({
    _id: new ObjectId(),
    userId: user._id,
    businessName: user.businessName ?? `${user.name}'s Shop`,
    businessDescription: user.businessDescription ?? "Selling things we no longer need at home, mostly books and small appliances.",
    nidOrDocument: null,
    status,
    reviewedBy: status === "pending" ? null : admin._id,
    reviewedAt: status === "pending" ? null : daysAgo(days - 1),
    createdAt: daysAgo(days),
  });
  await collections.sellerApplications.insertMany([
    application(sellers[0]!, "approved", 120),
    application(sellers[1]!, "approved", 95),
    application(sellers[2]!, "approved", 62),
    application(buyers[2]!, "rejected", 35),
    application(pendingSeller, "pending", 3),
  ]);

  // Catalogue
  const categoryDocs: Category[] = categories.map((category) => ({
    _id: new ObjectId(),
    name: category.name,
    description: category.description,
    image: photo(category.image),
    isActive: true,
    createdAt: daysAgo(200),
  }));
  await collections.categories.insertMany(categoryDocs);
  const categoryId = (name: string) => categoryDocs.find((category) => category.name === name)!._id;

  const listingDocs: Listing[] = listings.map((item, i) => {
    const createdAt = daysAgo(item.status === "pending" ? 1 : 2 + ((i * 37) % 118));
    return {
      _id: new ObjectId(),
      title: item.title,
      description: item.description,
      images: item.photos.map(photo),
      price: item.price,
      categoryId: categoryId(item.category),
      condition: item.condition,
      location: item.location,
      sellerId: sellers[item.seller]!._id,
      status: item.status ?? "approved",
      isFeatured: item.featured ?? false,
      views: item.status === "pending" ? 0 : 18 + ((i * 53) % 240),
      isHidden: false,
      deletedAt: null,
      createdAt,
      updatedAt: createdAt,
    };
  });

  // Sales history. These items were bought earlier, so they are separate, already sold listings.
  const history: { listing: number; buyer: User; days: number; status: OrderStatus; paid: OrderPaymentStatus }[] = [
    { listing: 9, buyer: buyers[0]!, days: 158, status: "delivered", paid: "paid" },
    { listing: 24, buyer: buyers[1]!, days: 132, status: "delivered", paid: "paid" },
    { listing: 3, buyer: buyers[1]!, days: 118, status: "delivered", paid: "paid" },
    { listing: 16, buyer: buyers[0]!, days: 97, status: "delivered", paid: "paid" },
    { listing: 11, buyer: buyers[2]!, days: 88, status: "delivered", paid: "paid" },
    { listing: 28, buyer: buyers[2]!, days: 71, status: "delivered", paid: "paid" },
    { listing: 13, buyer: buyers[3]!, days: 58, status: "delivered", paid: "paid" },
    { listing: 36, buyer: buyers[0]!, days: 44, status: "delivered", paid: "paid" },
    { listing: 1, buyer: buyers[3]!, days: 31, status: "refunded", paid: "refunded" },
    { listing: 10, buyer: buyers[0]!, days: 19, status: "delivered", paid: "paid" },
    { listing: 25, buyer: buyers[0]!, days: 5, status: "shipped", paid: "paid" },
    { listing: 32, buyer: buyers[1]!, days: 1, status: "confirmed", paid: "paid" },
  ];
  const flow: OrderStatus[] = ["pending", "confirmed", "shipped", "delivered"];
  const soldListings: Listing[] = [];
  const orders: Order[] = [];
  const payments: Payment[] = [];
  const reviews: Review[] = [];

  for (const sale of history) {
    const original = listingDocs[sale.listing]!;
    const createdAt = daysAgo(sale.days);
    const listing: Listing = {
      ...original,
      _id: new ObjectId(),
      status: "sold",
      isFeatured: false,
      createdAt: daysAgo(sale.days + 6),
      updatedAt: createdAt,
    };
    soldListings.push(listing);

    const steps = sale.status === "refunded" ? (["pending", "confirmed", "refunded"] as const) : flow.slice(0, flow.indexOf(sale.status) + 1);
    const order: Order = {
      _id: new ObjectId(),
      orderNumber: newOrderNumber(),
      buyerId: sale.buyer._id,
      sellerId: listing.sellerId,
      listingId: listing._id,
      listingSnapshot: { title: listing.title, image: listing.images[0]!, condition: listing.condition, location: listing.location },
      amount: listing.price,
      status: sale.status,
      paymentStatus: sale.paid,
      shippingAddress: { fullName: sale.buyer.name, phone: "01611000004", address: "House 12, Road 5", city: "Dhaka" },
      timeline: steps.map((status, i) => ({ status, at: new Date(createdAt.getTime() + (i * DAY) / 2) })),
      refundRequest:
        sale.status === "refunded"
          ? { reason: "The seller could not send it in time.", status: "approved", requestedAt: createdAt, resolvedAt: createdAt }
          : null,
      createdAt,
      updatedAt: createdAt,
    };
    orders.push(order);
    payments.push({
      _id: new ObjectId(),
      orderId: order._id,
      transactionId: `DEMO-${order.orderNumber}`,
      amount: order.amount,
      method: "demo",
      status: sale.paid === "refunded" ? "refunded" : "paid",
      gatewayResponse: null,
      createdAt,
      updatedAt: createdAt,
    });
    // The newest delivered order is left unreviewed so the review form can be tried out.
    if (sale.status === "delivered" && sale.days !== 19) {
      const [rating, comment] = reviewTexts[reviews.length]!;
      reviews.push({
        _id: new ObjectId(),
        orderId: order._id,
        reviewerId: sale.buyer._id,
        sellerId: order.sellerId,
        listingId: listing._id,
        rating,
        comment,
        createdAt: daysAgo(sale.days - 4),
      });
    }
  }

  await collections.listings.insertMany([...listingDocs, ...soldListings]);
  await collections.orders.insertMany(orders);
  await collections.payments.insertMany(payments);
  await collections.reviews.insertMany(reviews);
  await collections.users.updateOne(
    { _id: buyers[0]!._id },
    { $set: { wishlist: [listingDocs[4]!._id, listingDocs[15]!._id, listingDocs[22]!._id] } },
  );

  const notification = (userId: ObjectId, type: Notification["type"], title: string, message: string, link: string): Notification => ({
    _id: new ObjectId(),
    userId,
    type,
    title,
    message,
    link,
    isRead: false,
    createdAt: daysAgo(1),
  });
  await collections.notifications.insertMany([
    notification(admin._id, "application", "Seller application", 'Mitu Das applied to sell as "Mitu\'s Closet".', "/dashboard/admin/sellers"),
    notification(admin._id, "listing", "New listing to review", `${sellers[0]!.businessName} submitted "${listings.at(-2)!.title}".`, "/dashboard/admin/listings?status=pending"),
    notification(sellers[0]!._id, "order", "New order received", `"${listings[32]!.title}" was bought. Ship it to complete the sale.`, "/dashboard/seller/sales"),
    notification(buyers[0]!._id, "order", "Your order is on the way", `"${listings[25]!.title}" has been shipped. Mark it as delivered when it arrives.`, `/dashboard/orders/${orders.at(-2)!._id}`),
  ]);

  console.log(`Seeded ${users.length} users, ${listingDocs.length + soldListings.length} listings and ${orders.length} orders.`);
  console.table([
    { role: "Admin", email: admin.email, password: passwords.admin },
    { role: "Seller", email: sellers[0]!.email, password: passwords.seller },
    { role: "Buyer", email: buyers[0]!.email, password: passwords.user },
    { role: "Pending seller", email: pendingSeller.email, password: passwords.seller },
  ]);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => client.close());
