import { z } from "zod";
import { objectId, optionalText, pagination } from "../../utils/query.js";
import { imageUrl } from "../uploads/uploads.routes.js";

export const CONDITIONS = ["new", "like-new", "used", "refurbished"] as const;
export const LISTING_STATUSES = ["pending", "approved", "rejected", "sold", "active"] as const;
export const SORTS = ["newest", "price-asc", "price-desc", "popular"] as const;

export const listingBody = z.object({
  title: z.string().trim().min(5, "Title must be at least 5 characters.").max(90, "Title can be at most 90 characters."),
  description: z
    .string()
    .trim()
    .min(30, "Describe the item in at least 30 characters.")
    .max(3000, "Description can be at most 3000 characters."),
  categoryId: objectId,
  condition: z.enum(CONDITIONS, "Choose a condition."),
  // Bounds follow what Stripe accepts for a single BDT charge.
  price: z
    .number("Enter a price.")
    .int("Use whole taka.")
    .min(100, "Price must be at least ৳100.")
    .max(999_999, "Price can be at most ৳999,999."),
  location: z.string().trim().min(3, "Enter an area and city.").max(80),
  images: z.array(imageUrl).min(1, "Add at least one photo.").max(5, "You can add up to 5 photos."),
});
export type ListingBody = z.infer<typeof listingBody>;

const optionalPrice = z
  .string()
  .optional()
  .transform((value) => (value ? Number(value) : undefined))
  .pipe(z.number().min(0).optional());

export const browseQuery = z.object({
  search: optionalText,
  category: z.union([z.literal("").transform(() => undefined), objectId]).optional(),
  condition: optionalText.pipe(
    z
      .string()
      .transform((value) => value.split(","))
      .pipe(z.array(z.enum(CONDITIONS)))
      .optional(),
  ),
  minPrice: optionalPrice,
  maxPrice: optionalPrice,
  location: optionalText,
  sort: z.enum(SORTS).default("newest"),
  page: pagination.page,
  limit: pagination.limit.default(12),
});
export type BrowseQuery = z.infer<typeof browseQuery>;

export const manageQuery = z.object({
  search: optionalText,
  status: optionalText.pipe(z.enum(LISTING_STATUSES).optional()),
  category: z.union([z.literal("").transform(() => undefined), objectId]).optional(),
  sellerId: objectId.optional(),
  sort: z.enum(SORTS).default("newest"),
  ...pagination,
});
export type ManageQuery = z.infer<typeof manageQuery>;
