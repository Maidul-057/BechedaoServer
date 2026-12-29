import "dotenv/config";
import { z } from "zod";

const url = z.url().transform((value) => value.replace(/\/+$/, ""));

const schema = z.object({
  NODE_ENV: z.string().default("development"),
  PORT: z.coerce.number().default(5000),
  // Proxies between a visitor and this server. Rate limits need it to tell visitors apart.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(1),
  SERVER_URL: url.default("http://localhost:5000"),
  CLIENT_URL: url.default("http://localhost:3000"),
  MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),
  MONGODB_DB: z.string().default("bechedaw"),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default("gemini-flash-latest"),
  // Used when the first model is overloaded or out of quota.
  GEMINI_FALLBACK_MODEL: z.string().default("gemini-flash-lite-latest"),
});

// Treat blank values in .env as "not set".
const provided = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== ""));

export const env = schema.parse(provided);
