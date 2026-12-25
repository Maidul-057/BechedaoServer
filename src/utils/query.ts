import { ObjectId } from "mongodb";
import { z } from "zod";

export const objectId = z
  .string()
  .regex(/^[0-9a-f]{24}$/i, "Invalid id")
  .transform((value) => new ObjectId(value));

export const idParams = z.object({ id: objectId });

export const pagination = {
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(10),
};

/** Drops empty query-string values so `?category=` means "no filter". */
export const optionalText = z
  .string()
  .trim()
  .max(100)
  .optional()
  .transform((value) => value || undefined);

export const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const contains = (value: string) => ({ $regex: escapeRegex(value), $options: "i" });

export interface Page<T> {
  items: T[];
  page: number;
  totalPages: number;
  total: number;
}

export function toPage<T>(items: T[], total: number, page: number, limit: number): Page<T> {
  return { items, total, page, totalPages: Math.max(1, Math.ceil(total / limit)) };
}

/** Pipeline tail that returns one page of rows plus the total count in a single round trip. */
export function pageFacet(page: number, limit: number, rowStages: object[] = []) {
  return [
    {
      $facet: {
        items: [{ $skip: (page - 1) * limit }, { $limit: limit }, ...rowStages],
        meta: [{ $count: "total" }],
      },
    },
    { $project: { items: 1, total: { $ifNull: [{ $first: "$meta.total" }, 0] } } },
  ];
}

/** Joins a public view of a user. Never exposes contact details unless asked to. */
export function lookupUser(localField: string, as: string, extraFields: string[] = []) {
  return [
    {
      $lookup: {
        from: "users",
        localField,
        foreignField: "_id",
        as,
        pipeline: [
          {
            $project: {
              name: 1,
              businessName: 1,
              profileImage: 1,
              ...Object.fromEntries(extraFields.map((field) => [field, 1])),
            },
          },
        ],
      },
    },
    { $set: { [as]: { $ifNull: [{ $first: `$${as}` }, null] } } },
  ];
}
