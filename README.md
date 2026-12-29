# Bechedaw.com (API)

The Express and MongoDB API behind Bechedaw.com, a community marketplace for pre-owned goods.

- **Live API:** https://bechedaw-shop-api.onrender.com
- **Live site:** https://bechedaw-shop.vercel.app
- **Client repository:** https://github.com/Maidul-057/BechedaoClient

## Features

- JWT login checks through the client's JWKS. Role, ban and seller approval are read from the database on every request, so a ban takes effect at once.
- Admin, seller and buyer permissions enforced on each route.
- Listing search, filters, sorting and pagination done in MongoDB.
- Stripe Checkout with prices read from the database, never from the browser.
- An item is held for one buyer while they pay. A payment is applied once, even if the redirect and the webhook both arrive. If the order can no longer be fulfilled, the money is refunded automatically.
- Gemini assistant that can only recommend listings the database returned.
- Identity documents that only the owner and admins can open.
- Notifications, reviews, and analytics for each role.

## Run it locally

You need Node.js 22 or newer and a MongoDB **replica set**, because payments use transactions. Atlas always is one.

```bash
npm install
cp .env.example .env   # then fill it in
npm run seed
npm run dev
```

| Variable | Purpose |
| --- | --- |
| `SERVER_URL` | This API's public URL. Stripe sends buyers back here |
| `CLIENT_URL` | The website's exact URL, for CORS, redirects and token checks |
| `MONGODB_URI`, `MONGODB_DB` | Database. The client must use the same one |
| `STRIPE_SECRET_KEY` | Stripe test mode key (`sk_test_...`) |
| `STRIPE_WEBHOOK_SECRET` | Signing secret of the webhook below |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | Bechedaw Assistant |
| `TRUST_PROXY_HOPS` | Proxies in front of the server, so rate limits see the real visitor. `3` on Render |
| `GEMINI_FALLBACK_MODEL` | Used when the first model is overloaded. Defaults to `gemini-flash-lite-latest` |

| Command | What it does |
| --- | --- |
| `npm run seed` | Adds demo data. It stops if the database already has users |
| `npm run seed -- --reset` | **Deletes everything** in `MONGODB_DB`, then seeds it |
| `npm test` | Integration tests in a temporary database, with stand-ins for Stripe and Gemini |
| `npm run build` | Compiles to `dist` |

## Test accounts

| Role | Email | Password |
| --- | --- | --- |
| Admin | `admin@bechedaw.com` | `Admin123` |
| Seller | `seller@bechedaw.com` | `Seller123` |
| Buyer | `buyer@bechedaw.com` | `Buyer123` |

## Endpoints

All paths start with `/api`. `manage` routes are for admins.

| Path | Purpose |
| --- | --- |
| `/users` | Own profile and wishlist, and user management |
| `/seller-applications` | Apply to sell, and review applications |
| `/categories` | Categories |
| `/listings` | Public search and details, a seller's own listings, and moderation |
| `/orders` | Purchases, sales, delivery and refunds |
| `/payments` | Checkout, Stripe return and webhook, and transactions |
| `/reviews` | Seller reviews and testimonials |
| `/notifications` | Notifications |
| `/uploads` | Photos and private documents |
| `/analytics` | Dashboard figures for each role |
| `/assistant` | Bechedaw Assistant |
| `/contact` | Contact form |

## Deploy on Render

1. Create a MongoDB Atlas cluster and allow access from anywhere (`0.0.0.0/0`), since Render's free servers share their outgoing addresses.
2. In Render, create a **Web Service** from this repository. Pick the region closest to the database.

   | Setting | Value |
   | --- | --- |
   | Build command | `npm ci --include=dev && npm run build` |
   | Start command | `npm start` |
   | Health check path | `/` |

3. Add the variables above with live URLs, plus `NODE_ENV=production` and `TRUST_PROXY_HOPS=3`.
4. Run `npm run seed` once from your computer with the Atlas `MONGODB_URI`.
5. In Stripe, add a webhook to `<SERVER_URL>/api/payments/webhook` with the events `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded` and `checkout.session.async_payment_failed`. Then set `STRIPE_WEBHOOK_SECRET` and redeploy.

Free Render servers sleep after 15 minutes without visitors. The next request can take up to a minute.

## npm packages

`express`, `mongodb`, `zod`, `jose`, `stripe`, `@google/genai`, `helmet`, `cors`, `express-rate-limit`, `dotenv`. For development: `typescript`, `tsx`, `better-auth` (password hashing in the seed script).
