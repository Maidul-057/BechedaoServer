import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Category, Listing, User } from "../src/config/types.js";
import { buy, call, gemini, makeCategory, makeListing, makeUser, teardown } from "./helpers.js";

let admin: User, seller: User, buyer: User, phones: Category, sofas: Category, iphone: Listing;
before(async () => {
  [admin, seller, buyer] = await Promise.all([makeUser("admin"), makeUser("seller"), makeUser("user")]);
  [phones, sofas] = await Promise.all([makeCategory("Phones"), makeCategory("Sofas")]);
  iphone = await makeListing(seller, phones, { title: "iPhone 11", price: 28_000, location: "Dhanmondi, Dhaka", views: 90 });
  await Promise.all([
    makeListing(seller, phones, { title: "iPhone 14", price: 80_000, condition: "like-new", location: "Khulshi, Chattogram", views: 10 }),
    makeListing(seller, phones, { title: "Galaxy S21", description: "Better than an iPhone (really), says the owner.", price: 30_000, views: 50 }),
    makeListing(seller, sofas, { title: "Green sofa", price: 20_000, condition: "refurbished", location: "Sylhet" }),
    makeListing(seller, phones, { title: "Hidden iPhone", status: "pending" }),
    makeListing(seller, phones, { title: "Rejected iPhone", status: "rejected" }),
  ]);
});
after(teardown);

const titles = async (query: string) => (await call(`/listings?${query}`)).body.items.map((item: Listing) => item.title);

test("search, filters and sorting run in the database", async () => {
  assert.deepEqual((await titles("search=iphone&sort=price-asc")), ["iPhone 11", "Galaxy S21", "iPhone 14"]);
  assert.deepEqual(await titles("search=iphone&maxPrice=30000&location=dhaka&condition=used&sort=price-desc"), ["Galaxy S21", "iPhone 11"]);
  assert.deepEqual(await titles("minPrice=25000&maxPrice=29000"), ["iPhone 11"]);
  assert.deepEqual(await titles(`category=${sofas._id}`), ["Green sofa"]);
  assert.deepEqual((await titles("condition=like-new,refurbished&sort=price-asc")), ["Green sofa", "iPhone 14"]);
  assert.deepEqual((await titles("sort=popular")).slice(0, 2), ["iPhone 11", "Galaxy S21"]);
  assert.deepEqual(await titles("search=%28really%29"), ["Galaxy S21"], "regex characters are literal");
  assert.deepEqual(await titles("search=.*zzz"), []);
});

test("pagination and hostile query strings", async () => {
  const [one, two] = await Promise.all([call("/listings?limit=3&page=1"), call("/listings?limit=3&page=2")]);
  assert.deepEqual([one.body.total, one.body.totalPages, one.body.items.length, two.body.items.length], [4, 2, 3, 1]);
  for (const query of ["search=a&search=b", "minPrice=abc", "category=abc", "page=0", "limit=9999", "sort=evil"]) {
    assert.equal((await call(`/listings?${query}`)).status, 400, query);
  }
  assert.equal((await call("/listings?search[$ne]=x&price[$gt]=0")).body.total, 4, "query operators are ignored");
});

test("dashboard statistics", async () => {
  await buy(buyer, await makeListing(seller, sofas, { title: "Sold chair", price: 4_000 }));
  const [user, shop, platform] = await Promise.all([
    call("/analytics/user", { as: buyer }),
    call("/analytics/seller", { as: seller }),
    call("/analytics/admin", { as: admin }),
  ]);
  assert.deepEqual([user.body.totalOrders, user.body.totalSpent], [1, 4000]);
  assert.deepEqual([shop.body.totalOrders, shop.body.totalRevenue, shop.body.pendingShipments], [1, 4000, 1]);
  assert.deepEqual(shop.body.listings, { total: 7, active: 4, pending: 1, sold: 1, rejected: 1 });
  assert.equal(shop.body.monthlySales.length, 6);
  assert.deepEqual([shop.body.monthlySales.at(-1).orders, shop.body.monthlySales.at(-1).revenue], [1, 4000]);
  assert.deepEqual([platform.body.totalRevenue, platform.body.totalOrders, platform.body.totalUsers], [4000, 1, 1]);
  assert.equal(platform.body.popularCategories[0].name, "Phones");
  assert.deepEqual([platform.body.topSellers[0].orders, platform.body.topSellers[0].revenue], [1, 4000]);
});

const modelSays = (...parts: object[]) => ({ candidates: [{ content: { role: "model", parts } }] });
const ask = (text: string) => call("/assistant/chat", { method: "POST", body: { messages: [{ role: "user", text }] } });

test("assistant cards come from the database, never from the model", async () => {
  gemini.replies.push(
    modelSays({ functionCall: { name: "search_listings", args: { query: "iphone", maxPrice: 30000, location: "Dhaka", condition: ["used"], sort: "junk" } } }),
    modelSays({ text: `Good match. [[${iphone._id}]] Also this. [[aaaaaaaaaaaaaaaaaaaaaaaa]]` }),
  );
  const { status, body } = await ask("I need a used iPhone under 30,000 BDT in Dhaka");
  assert.equal(status, 200);
  assert.equal(body.reply, "Good match. Also this.");
  assert.deepEqual(body.listings.map((item: Listing) => [item.title, item.price]), [["iPhone 11", 28_000]]);
  const sent = JSON.stringify(gemini.requests.at(-1)!.contents);
  assert.ok(sent.includes("iPhone 11") && !sent.includes("Hidden iPhone") && !sent.includes(seller.email), "only public facts reach the model");
});

test("assistant failures are friendly", async () => {
  const { status, body } = await ask("hello");
  assert.equal(status, 502);
  assert.match(body.message, /try again/i);
  assert.equal((await ask("x".repeat(501))).status, 400);
});

test("the assistant moves to the second model when the first is down", async () => {
  // null makes the stand-in answer with a 500.
  gemini.replies.push(null, modelSays({ text: "Hello, what are you looking for?" }));
  const { status, body } = await ask("hello");
  assert.equal(status, 200);
  assert.equal(body.reply, "Hello, what are you looking for?");
});
