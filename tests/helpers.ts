import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { ObjectId } from "mongodb";
import type { Category, Listing, Role, User } from "../src/config/types.js";

/*
 * Runs the real Express app against a real MongoDB replica set (MONGODB_URI from .env), in a
 * throwaway database. Only the two outside services, Stripe and Gemini, are replaced.
 */
const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const jwk = { ...(await exportJWK(publicKey)), kid: "test", alg: "EdDSA" };
const authServer = createServer((_req, res) => {
  res.setHeader("Content-Type", "application/json").end(JSON.stringify({ keys: [jwk] }));
});
const CLIENT_URL = await listen(authServer);

Object.assign(process.env, {
  CLIENT_URL,
  SERVER_URL: "http://api.test",
  MONGODB_DB: `bechedaw_test_${process.pid}`,
  STRIPE_SECRET_KEY: "sk_test_stub",
  STRIPE_WEBHOOK_SECRET: "whsec_stub",
  GEMINI_API_KEY: "stub",
});

function listen(server: Server) {
  return new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
  );
}

// ---- Stripe and Gemini stand-ins -------------------------------------------------------------
interface FakeSession {
  id: string;
  object: string;
  url: string;
  status: "open" | "complete" | "expired";
  payment_status: "unpaid" | "paid";
  amount_total: number;
  currency: string;
  payment_intent: string | null;
  metadata: Record<string, string>;
}
export const stripeState = { sessions: new Map<string, FakeSession>(), refunds: [] as string[] };
export const gemini = { replies: [] as (object | null)[], requests: [] as { contents: object[] }[] };

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === "api.stripe.com") return stripeResponse(url, init);
  if (url.hostname === "generativelanguage.googleapis.com") {
    gemini.requests.push(JSON.parse(String(init?.body)));
    const reply = gemini.replies.shift();
    return reply ? Response.json(reply) : Response.json({ error: { code: 500, message: "stub down" } }, { status: 500 });
  }
  return realFetch(input, init);
};

function stripeResponse(url: URL, init?: RequestInit) {
  const body = new URLSearchParams(init?.body ? Buffer.from(init.body as Uint8Array).toString() : "");
  const [, , resource, , id, action] = url.pathname.split("/");
  if (resource === "refunds") {
    const intent = body.get("payment_intent")!;
    if (!stripeState.refunds.includes(intent)) stripeState.refunds.push(intent);
    return Response.json({ id: "re_1", object: "refund" });
  }
  if (!id) {
    const session: FakeSession = {
      id: `cs_test_${stripeState.sessions.size + 1}`,
      object: "checkout.session",
      url: "https://checkout.stripe.com/pay",
      status: "open",
      payment_status: "unpaid",
      amount_total: Number(body.get("line_items[0][price_data][unit_amount]")),
      currency: body.get("line_items[0][price_data][currency]")!,
      payment_intent: null,
      metadata: { transactionId: body.get("metadata[transactionId]")! },
    };
    stripeState.sessions.set(session.id, session);
    return Response.json(session);
  }
  const session = stripeState.sessions.get(id)!;
  if (action === "expire") session.status = "expired";
  return Response.json(session);
}

/** The buyer finishes paying on Stripe's page. */
export function payOnStripe(sessionId: string) {
  const session = stripeState.sessions.get(sessionId)!;
  Object.assign(session, { status: "complete", payment_status: "paid", payment_intent: `pi_${sessionId}` });
}
export const latestSession = () => [...stripeState.sessions.values()].at(-1)!;

// ---- App -------------------------------------------------------------------------------------
const { default: app } = await import("../src/app.js");
const { client, collections, ensureIndexes } = await import("../src/config/db.js");
await ensureIndexes();
const apiServer = createServer(app);
const API = await listen(apiServer);
export { client, collections };

export async function teardown() {
  await client.db(process.env.MONGODB_DB).dropDatabase();
  await client.close();
  apiServer.close();
  authServer.close();
}

export async function tokenFor(userId: ObjectId, options: { expiresIn?: string; key?: typeof privateKey } = {}) {
  return new SignJWT({ role: "admin" }) // A lie in the payload must make no difference.
    .setProtectedHeader({ alg: "EdDSA", kid: "test" })
    .setSubject(userId.toString())
    .setIssuer(CLIENT_URL)
    .setAudience(CLIENT_URL)
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? "5m")
    .sign(options.key ?? privateKey);
}

interface CallOptions {
  as?: User;
  token?: string;
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
}
export async function call(path: string, { as, token, method = "GET", body, headers }: CallOptions = {}) {
  const auth = token ?? (as && (await tokenFor(as._id)));
  const isRaw = body instanceof Uint8Array || typeof body === "string";
  const response = await realFetch(`${API}/api${path}`, {
    method,
    redirect: "manual",
    headers: { ...(auth && { Authorization: `Bearer ${auth}` }), "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : isRaw ? (body as BodyInit) : JSON.stringify(body),
  });
  const text = await response.text();
  const isJson = response.headers.get("content-type")?.includes("json");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, body: (isJson ? JSON.parse(text) : text) as any, location: response.headers.get("location") };
}

// ---- Fixtures --------------------------------------------------------------------------------
let counter = 0;
export async function makeUser(role: Role, extra: Partial<User> = {}): Promise<User> {
  const user: User = {
    _id: new ObjectId(),
    name: `${role} ${++counter}`,
    email: `person${counter}@test.dev`,
    emailVerified: false,
    role,
    sellerStatus: role === "seller" ? "approved" : null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  };
  await collections.users.insertOne(user);
  return user;
}

export async function makeCategory(name = `Category ${++counter}`): Promise<Category> {
  const category = { _id: new ObjectId(), name, description: "For testing things", image: "https://images.unsplash.com/x", isActive: true, createdAt: new Date() };
  await collections.categories.insertOne(category);
  return category;
}

export async function makeListing(seller: User, category: Category, extra: Partial<Listing> = {}): Promise<Listing> {
  const listing: Listing = {
    _id: new ObjectId(),
    title: `Item ${++counter}`,
    description: "A perfectly ordinary item that is used for testing.",
    images: ["https://images.unsplash.com/x"],
    price: 5000,
    categoryId: category._id,
    condition: "used",
    location: "Mirpur, Dhaka",
    sellerId: seller._id,
    status: "approved",
    isFeatured: false,
    views: 0,
    isHidden: false,
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  };
  await collections.listings.insertOne(listing);
  return listing;
}

export const shippingAddress = { fullName: "Test Buyer", phone: "01712345678", address: "House 1, Road 2", city: "Dhaka" };

export async function placeOrder(buyer: User, listing: Listing) {
  const { body } = await call("/orders", { as: buyer, method: "POST", body: { listingId: listing._id, shippingAddress } });
  return body._id as string;
}
export const checkout = (buyer: User, orderId: string) =>
  call("/payments/checkout", { as: buyer, method: "POST", body: { orderId } });

export async function buy(buyer: User, listing: Listing) {
  const orderId = await placeOrder(buyer, listing);
  await checkout(buyer, orderId);
  const { id } = latestSession();
  payOnStripe(id);
  await call(`/payments/callback?session_id=${id}`);
  return orderId;
}
