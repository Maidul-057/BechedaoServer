import type { Request, RequestHandler } from "express";
import { createRemoteJWKSet, errors as joseErrors, jwtVerify } from "jose";
import { ObjectId } from "mongodb";
import { collections } from "../config/db.js";
import { env } from "../config/env.js";
import type { Role, User } from "../config/types.js";
import { AppError, forbidden } from "../utils/errors.js";

declare global {
  namespace Express {
    interface Request {
      user?: User;
    }
  }
}

// Better Auth signs tokens with a private key only it holds. We verify with its published public keys.
const jwks = createRemoteJWKSet(new URL(`${env.CLIENT_URL}/api/auth/jwks`));

/**
 * Verifies the Better Auth JWT, then loads the account from the database.
 * Role, seller status and bans always come from the database, never from the token or the
 * request, so an admin's decision applies to the very next call.
 */
export const requireAuth: RequestHandler = async (req, _res, next) => {
  const [scheme, token] = (req.headers.authorization ?? "").split(" ");
  if (scheme !== "Bearer" || !token) throw new AppError(401, "Please log in to continue.");

  let userId: string | undefined;
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer: env.CLIENT_URL, audience: env.CLIENT_URL });
    userId = payload.sub;
  } catch (error) {
    if (error instanceof joseErrors.JOSEError && !(error instanceof joseErrors.JWKSTimeout)) {
      throw new AppError(401, "Your session has expired. Please log in again.");
    }
    throw new AppError(503, "Could not verify your session right now. Please try again.");
  }

  const user = userId && ObjectId.isValid(userId) ? await collections.users.findOne({ _id: new ObjectId(userId) }) : null;
  if (!user) throw new AppError(401, "This account no longer exists.");
  if (user.isBanned) throw forbidden("This account has been banned.", "BANNED");

  req.user = user;
  next();
};

/** The authenticated account. Only call this in handlers mounted behind requireAuth. */
export function currentUser(req: Request): User {
  if (!req.user) throw new AppError(401, "Please log in to continue.");
  return req.user;
}

export const requireRole =
  (...roles: Role[]): RequestHandler =>
  (req, _res, next) => {
    if (!roles.includes(currentUser(req).role)) throw forbidden();
    next();
  };

/** Seller-only APIs: pending and rejected sellers are turned away. */
export const requireApprovedSeller: RequestHandler = (req, _res, next) => {
  const user = currentUser(req);
  if (user.role !== "seller") throw forbidden("Only sellers can do this.");
  if (user.sellerStatus !== "approved") {
    throw forbidden("Your seller account is waiting for admin approval.", "SELLER_NOT_APPROVED");
  }
  next();
};

/** Creating and changing listings also needs a seller in good standing. */
export const requireActiveSeller: RequestHandler = (req, _res, next) => {
  if (currentUser(req).isSuspended) {
    throw forbidden("Your seller account is suspended. Contact support for help.", "SELLER_SUSPENDED");
  }
  next();
};

export const adminOnly = [requireAuth, requireRole("admin")];
/** Buyers and sellers can both purchase. Admin accounts cannot. */
export const shopperOnly = [requireAuth, requireRole("user", "seller")];
export const sellerOnly = [requireAuth, requireApprovedSeller];
