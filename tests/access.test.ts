import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { generateKeyPair } from "jose";
import type { Category, User } from "../src/config/types.js";
import { buy, call, collections, makeCategory, makeListing, makeUser, teardown, tokenFor } from "./helpers.js";

let admin: User, buyer: User, seller: User, otherSeller: User, pendingSeller: User, category: Category;
before(async () => {
  [admin, buyer, seller, otherSeller, pendingSeller] = await Promise.all([
    makeUser("admin"),
    makeUser("user"),
    makeUser("seller"),
    makeUser("seller"),
    makeUser("seller", { sellerStatus: "pending" }),
  ]);
  category = await makeCategory();
});
after(teardown);

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const upload = (as: User, purpose = "public", body: Uint8Array = PNG) =>
  call(`/uploads?purpose=${purpose}`, { as, method: "POST", body, headers: { "Content-Type": "image/png" } });
const listingBody = () => ({
  title: "Walnut study table",
  description: "Solid walnut study table with two drawers, used for a year.",
  categoryId: category._id,
  condition: "used",
  price: 6500,
  location: "Uttara, Dhaka",
  images: ["https://images.unsplash.com/photo"],
});

test("tokens must be present, unexpired and signed by Better Auth", async () => {
  assert.equal((await call("/users/me")).status, 401);
  assert.equal((await call("/users/me", { token: "nonsense" })).status, 401);
  assert.equal((await call("/users/me", { token: await tokenFor(buyer._id, { expiresIn: "-1m" }) })).status, 401);
  const forged = await generateKeyPair("EdDSA");
  assert.equal((await call("/users/me", { token: await tokenFor(buyer._id, { key: forged.privateKey }) })).status, 401);
  assert.equal((await call("/users/me", { as: buyer })).body.email, buyer.email);
});

test("each role is kept out of the others' APIs", async () => {
  const adminPaths = ["/analytics/admin", "/users/manage?role=user", "/listings/manage", "/orders/manage", "/payments/manage", "/reviews/manage", "/categories/manage", "/seller-applications/manage"];
  const sellerPaths = ["/analytics/seller", "/listings/mine", "/orders/sales", "/payments/sales", "/reviews/received"];
  const shopperPaths = ["/analytics/user", "/orders/mine", "/payments/mine", "/reviews/mine", "/users/me/wishlist"];
  const check = async (paths: string[], user: User, status: number) => {
    for (const path of paths) assert.equal((await call(path, { as: user })).status, status, `${user.role} ${user.sellerStatus} ${path}`);
  };
  await check(adminPaths, admin, 200);
  await check([...sellerPaths, ...shopperPaths], admin, 403);
  await check([...sellerPaths, ...shopperPaths], seller, 200);
  await check(adminPaths, seller, 403);
  await check(shopperPaths, buyer, 200);
  await check([...adminPaths, ...sellerPaths], buyer, 403);
  await check([...adminPaths, ...sellerPaths], pendingSeller, 403);
  for (const user of [buyer, admin, pendingSeller]) {
    assert.equal((await call("/listings", { as: user, method: "POST", body: listingBody() })).status, 403);
  }
});

test("nobody can promote themselves through the profile endpoint", async () => {
  const { body } = await call("/users/me", { as: buyer, method: "PATCH", body: { name: "New Name", role: "admin", sellerStatus: "approved", isBanned: false } });
  assert.deepEqual([body.name, body.role, body.sellerStatus], ["New Name", "user", null]);
});

test("listing lifecycle: pending, approved, re-reviewed after edits, owned by one seller", async () => {
  const { status, body } = await call("/listings", { as: seller, method: "POST", body: { ...listingBody(), status: "approved", isFeatured: true, sellerId: buyer._id } });
  assert.equal(status, 201);
  const saved = await collections.listings.findOne({ title: "Walnut study table" });
  assert.deepEqual([saved!.status, saved!.isFeatured, saved!.sellerId.equals(seller._id)], ["pending", false, true]);
  const path = `/listings/mine/${body._id}`;
  assert.equal((await call(`/listings/${body._id}`)).status, 404, "pending listings are not public");

  assert.equal((await call(`/listings/manage/${body._id}/review`, { as: admin, method: "PATCH", body: { decision: "approved" } })).status, 200);
  assert.equal((await call(`/listings/${body._id}`)).status, 200);
  assert.ok(await collections.notifications.findOne({ userId: seller._id, title: "Listing approved" }));

  assert.equal((await call(path, { as: otherSeller, method: "PATCH", body: listingBody() })).status, 404);
  assert.equal((await call(path, { as: otherSeller, method: "DELETE" })).status, 404);

  await call(`/users/me/wishlist/${body._id}`, { as: buyer, method: "PUT" });
  const cheaper = { ...listingBody(), price: 6000 };
  assert.equal((await call(path, { as: seller, method: "PATCH", body: cheaper })).body.status, "approved");
  assert.ok(await collections.notifications.findOne({ userId: buyer._id, type: "price-drop" }));
  assert.equal((await call(path, { as: seller, method: "PATCH", body: { ...cheaper, title: "Something else entirely" } })).body.status, "pending");
});

test("listing input is validated on the server", async () => {
  const bad = [{ price: 0 }, { price: "6500" }, { price: 99.5 }, { images: [] }, { images: ["https://evil.example/x.png"] }, { categoryId: "nope" }, { categoryId: buyer._id }, { condition: "broken" }];
  for (const change of bad) {
    const { status } = await call("/listings", { as: seller, method: "POST", body: { ...listingBody(), ...change } });
    assert.equal(status, 400, JSON.stringify(change));
  }
});

test("deleting a sold listing leaves the order as it was", async () => {
  const listing = await makeListing(seller, category, { title: "Old radio" });
  const orderId = await buy(buyer, listing);
  assert.equal((await call(`/listings/mine/${listing._id}`, { as: seller, method: "PATCH", body: listingBody() })).status, 409);
  assert.equal((await call(`/listings/mine/${listing._id}`, { as: seller, method: "DELETE" })).status, 200);
  const order = await call(`/orders/mine/${orderId}`, { as: buyer });
  assert.equal(order.body.listingSnapshot.title, "Old radio");
  assert.equal((await call(`/orders/mine/${orderId}`, { as: otherSeller })).status, 404);
  assert.equal((await call(`/categories/${category._id}`, { as: admin, method: "DELETE" })).status, 409, "category still in use");
});

test("seller application: private document, approval, rejection", async () => {
  const [applicant, refused] = [await makeUser("user"), await makeUser("user")];
  const apply = async (user: User, nidOrDocument: string) =>
    call("/seller-applications", { as: user, method: "POST", body: { businessName: "Corner Shop", businessDescription: "Used books and stationery from home.", nidOrDocument } });

  const doc = (await upload(applicant, "document")).body.url as string;
  const id = doc.split("/").at(-1);
  assert.equal((await call(`/uploads/${id}`)).status, 404, "not public");
  assert.equal((await call(`/uploads/${id}/document`)).status, 401);
  assert.equal((await call(`/uploads/${id}/document`, { as: buyer })).status, 403);
  assert.equal((await call(`/uploads/${id}/document`, { as: admin })).status, 200);
  assert.equal((await apply(refused, doc)).status, 400, "cannot submit someone else's document");

  assert.equal((await apply(applicant, doc)).status, 201);
  await apply(refused, (await upload(refused, "document")).body.url);
  const pending = (await call("/seller-applications/manage?status=pending", { as: admin })).body.items as { _id: string; userId: string }[];
  const decide = (user: User, decision: string) =>
    call(`/seller-applications/manage/${pending.find((item) => item.userId === user._id.toString())!._id}/review`, { as: admin, method: "PATCH", body: { decision } });
  assert.equal((await decide(applicant, "approved")).status, 200);
  assert.equal((await decide(applicant, "rejected")).status, 409, "already decided");
  assert.equal((await decide(refused, "rejected")).status, 200);

  const [yes, no] = await Promise.all([applicant, refused].map((user) => collections.users.findOne({ _id: user._id })));
  assert.deepEqual([yes!.role, yes!.sellerStatus, yes!.businessName], ["seller", "approved", "Corner Shop"]);
  assert.equal(no!.role, "user");
  assert.ok(await collections.notifications.findOne({ userId: refused._id, type: "application" }));
});

test("uploads must really be images", async () => {
  assert.equal((await upload(buyer, "public", Buffer.from("<script>alert(1)</script>"))).status, 400);
  assert.equal((await upload(buyer)).status, 201);
});

test("banning locks an account out and hides its listings", async () => {
  const target = await makeUser("seller");
  const listing = await makeListing(target, category);
  assert.equal((await call(`/users/manage/${target._id}/suspend`, { as: admin, method: "PATCH", body: { isSuspended: true } })).status, 200);
  assert.equal((await call(`/listings/${listing._id}`)).status, 404);
  assert.equal((await call("/listings", { as: target, method: "POST", body: listingBody() })).status, 403);
  assert.equal((await call("/orders/sales", { as: target })).status, 200, "can still finish sales");

  await call(`/users/manage/${target._id}/ban`, { as: admin, method: "PATCH", body: { isBanned: true } });
  assert.equal((await call("/users/me", { as: target })).status, 403);
  await call(`/users/manage/${target._id}/suspend`, { as: admin, method: "PATCH", body: { isSuspended: false } });
  assert.equal((await call(`/listings/${listing._id}`)).status, 404, "still banned");
  await call(`/users/manage/${target._id}/ban`, { as: admin, method: "PATCH", body: { isBanned: false } });
  assert.equal((await call(`/listings/${listing._id}`)).status, 200);
  assert.equal((await call(`/users/manage/${admin._id}/ban`, { as: admin, method: "PATCH", body: { isBanned: true } })).status, 404, "admins cannot be banned");
});
