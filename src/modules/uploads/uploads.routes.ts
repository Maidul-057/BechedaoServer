import express, { Router } from "express";
import { Binary, ObjectId } from "mongodb";
import { collections } from "../../config/db.js";
import type { Upload } from "../../config/types.js";
import { currentUser, requireAuth } from "../../middleware/auth.js";
import { badRequest, forbidden, notFound } from "../../utils/errors.js";
import { idParams } from "../../utils/query.js";
import { z } from "zod";

export const uploadsRouter = Router();

const UPLOAD_PATH = /^\/api\/uploads\/([0-9a-f]{24})$/;

/** Images must be ones we host, or the stock photos used by the demo data. */
export const imageUrl = z
  .string()
  .refine(
    (value) => UPLOAD_PATH.test(value) || value.startsWith("https://images.unsplash.com/"),
    "Please upload the image using the form.",
  );

/** Confirms a private document was uploaded by the person submitting it. */
export async function assertOwnDocument(path: string, userId: ObjectId) {
  const id = UPLOAD_PATH.exec(path)?.[1];
  const upload = id && (await collections.uploads.findOne({ _id: new ObjectId(id), ownerId: userId, isPrivate: true }));
  if (!upload) throw badRequest("Please upload your NID or business document.");
}

// Trust the file's own bytes, not the Content-Type header the browser sent.
function detectImageType(bytes: Buffer): string | null {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "image/png";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

uploadsRouter.post("/", requireAuth, express.raw({ type: "image/*", limit: "4mb" }), async (req, res) => {
  const { purpose } = z.object({ purpose: z.enum(["public", "document"]).default("public") }).parse(req.query);
  const contentType = Buffer.isBuffer(req.body) ? detectImageType(req.body) : null;
  if (!contentType) throw badRequest("Please upload a JPG, PNG or WebP image.");

  const { insertedId } = await collections.uploads.insertOne({
    ownerId: currentUser(req)._id,
    contentType,
    isPrivate: purpose === "document",
    data: new Binary(req.body),
    createdAt: new Date(),
  } as Upload);
  res.status(201).json({ url: `/api/uploads/${insertedId}` });
});

uploadsRouter.get("/:id", async (req, res) => {
  const upload = await collections.uploads.findOne({ _id: idParams.parse(req.params).id, isPrivate: false });
  if (!upload) throw notFound("Image");
  res.set("Cache-Control", "public, max-age=31536000, immutable").type(upload.contentType).send(upload.data.buffer);
});

uploadsRouter.get("/:id/document", requireAuth, async (req, res) => {
  const user = currentUser(req);
  const upload = await collections.uploads.findOne({ _id: idParams.parse(req.params).id });
  if (!upload) throw notFound("Document");
  if (user.role !== "admin" && !upload.ownerId.equals(user._id)) throw forbidden();
  res.set("Cache-Control", "private, no-store").type(upload.contentType).send(upload.data.buffer);
});
