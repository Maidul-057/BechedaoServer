import cors from "cors";
import express from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import { ensureIndexes } from "./config/db.js";
import { env } from "./config/env.js";
import { errorHandler, notFoundHandler } from "./middleware/error.js";
import { apiRouter } from "./routes.js";
import { webhookHandler } from "./modules/payments/payments.routes.js";

const app = express();

app.set("trust proxy", env.TRUST_PROXY_HOPS);
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
app.use(cors({ origin: env.CLIENT_URL, maxAge: 86_400 }));

// Runs once per instance. Requests wait for it, and a failed attempt is retried by the next request.
let ready: Promise<void> | undefined;
app.use(async (_req, _res, next) => {
  ready ??= ensureIndexes().catch((error) => {
    ready = undefined;
    throw error;
  });
  await ready;
  next();
});

// Stripe signs the raw body, so this route must come before the JSON parser.
app.post("/api/payments/webhook", express.raw({ type: "application/json" }), webhookHandler);

app.use(express.json({ limit: "200kb" }));
app.use(
  "/api",
  rateLimit({
    windowMs: 60_000,
    limit: 300,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { message: "Too many requests. Please slow down." },
  }),
);

app.get("/", (_req, res) => {
  res.json({ name: "Bechedaw.com API", status: "ok" });
});
app.use("/api", apiRouter);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
