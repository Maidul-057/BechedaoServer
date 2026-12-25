import type { ObjectId } from "mongodb";

export type Role = "admin" | "user" | "seller";
export type SellerStatus = "pending" | "approved" | "rejected";

export interface User {
  _id: ObjectId;
  name: string;
  email: string;
  emailVerified: boolean;
  profileImage?: string | null;
  phone?: string | null;
  address?: string | null;
  role: Role;
  sellerStatus?: SellerStatus | null;
  /** Set by an admin. A suspended seller can finish existing sales but cannot list. */
  isSuspended?: boolean;
  businessName?: string | null;
  businessDescription?: string | null;
  isBanned?: boolean;
  wishlist?: ObjectId[];
  createdAt: Date;
  updatedAt: Date;
}

export interface Category {
  _id: ObjectId;
  name: string;
  description: string;
  image: string;
  isActive: boolean;
  createdAt: Date;
}

export type Condition = "new" | "like-new" | "used" | "refurbished";
export type ListingStatus = "pending" | "approved" | "rejected" | "sold" | "active";

export interface Listing {
  _id: ObjectId;
  title: string;
  description: string;
  images: string[];
  price: number;
  categoryId: ObjectId;
  condition: Condition;
  location: string;
  sellerId: ObjectId;
  status: ListingStatus;
  rejectionReason?: string | null;
  isFeatured: boolean;
  views: number;
  /** Hidden from the marketplace while its seller is banned or suspended. */
  isHidden: boolean;
  /** Soft delete keeps order history intact. */
  deletedAt: Date | null;
  /** Held for one order while its buyer is on the payment page. */
  reservedBy?: ObjectId | null;
  reservedUntil?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type OrderStatus = "pending" | "confirmed" | "shipped" | "delivered" | "cancelled" | "refunded";
export type OrderPaymentStatus = "unpaid" | "paid" | "failed" | "refunded";

export interface ShippingAddress {
  fullName: string;
  phone: string;
  address: string;
  city: string;
  note?: string;
}

export interface Order {
  _id: ObjectId;
  orderNumber: string;
  buyerId: ObjectId;
  sellerId: ObjectId;
  listingId: ObjectId;
  /** Copy of the listing at purchase time, so later edits never rewrite history. */
  listingSnapshot: { title: string; image: string; condition: Condition; location: string };
  amount: number;
  status: OrderStatus;
  paymentStatus: OrderPaymentStatus;
  shippingAddress: ShippingAddress;
  timeline: { status: OrderStatus; at: Date; note?: string }[];
  refundRequest?: {
    reason: string;
    status: "requested" | "approved" | "rejected";
    requestedAt: Date;
    resolvedAt?: Date;
  } | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Payment {
  _id: ObjectId;
  orderId: ObjectId;
  transactionId: string;
  amount: number;
  /** "demo" marks seeded records that never touched the gateway. */
  method: "stripe" | "demo";
  status: "pending" | "paid" | "failed" | "refunded";
  sessionId?: string;
  gatewayResponse: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Review {
  _id: ObjectId;
  orderId: ObjectId;
  reviewerId: ObjectId;
  sellerId: ObjectId;
  listingId: ObjectId;
  rating: number;
  comment: string;
  createdAt: Date;
}

export interface Notification {
  _id: ObjectId;
  userId: ObjectId;
  type: "listing" | "application" | "order" | "payment" | "price-drop" | "contact" | "account";
  title: string;
  message: string;
  link: string | null;
  isRead: boolean;
  createdAt: Date;
}

export interface SellerApplication {
  _id: ObjectId;
  userId: ObjectId;
  businessName: string;
  businessDescription: string;
  nidOrDocument: string | null;
  status: SellerStatus;
  reviewedBy: ObjectId | null;
  reviewedAt: Date | null;
  createdAt: Date;
}

export interface Upload {
  _id: ObjectId;
  ownerId: ObjectId;
  contentType: string;
  /** Identity documents are private: only the owner and admins can read them. */
  isPrivate: boolean;
  data: import("mongodb").Binary;
  createdAt: Date;
}
