import { z } from "zod";
import { objectId, optionalText, pagination } from "../../utils/query.js";

export const ORDER_STATUSES = ["pending", "confirmed", "shipped", "delivered", "cancelled", "refunded"] as const;
export const PAYMENT_STATUSES = ["unpaid", "paid", "failed", "refunded"] as const;

/** Bangladeshi mobile numbers: 01XXXXXXXXX, with or without +88. */
export const phone = z
  .string()
  .trim()
  .transform((value) => value.replace(/[\s-]/g, ""))
  .pipe(z.string().regex(/^(\+?88)?01[3-9]\d{8}$/, "Enter a valid Bangladeshi mobile number."));

// There is deliberately no amount here. The price is always read from the database.
export const createOrderBody = z.object({
  listingId: objectId,
  shippingAddress: z.object({
    fullName: z.string().trim().min(3, "Enter the recipient's full name.").max(80),
    phone,
    address: z.string().trim().min(8, "Enter the full street address.").max(200),
    city: z.string().trim().min(2, "Enter a city.").max(50),
    note: z.string().trim().max(300).optional(),
  }),
});

const day = z.iso.date().transform((value) => new Date(`${value}T00:00:00+06:00`));

export const ordersQuery = z.object({
  search: optionalText,
  status: optionalText.pipe(z.enum(ORDER_STATUSES).optional()),
  paymentStatus: optionalText.pipe(z.enum(PAYMENT_STATUSES).optional()),
  refund: optionalText.pipe(z.literal("requested").optional()),
  from: optionalText.pipe(day.optional()),
  to: optionalText.pipe(day.optional()),
  ...pagination,
});
export type OrdersQuery = z.infer<typeof ordersQuery>;

export const reasonBody = z.object({
  reason: z.string().trim().min(10, "Explain the problem in at least 10 characters.").max(500),
});
