import { Router } from "express";
import { z } from "zod";
import { collections, inTransaction } from "../../config/db.js";
import type { SellerApplication, User } from "../../config/types.js";
import { adminOnly, currentUser, shopperOnly } from "../../middleware/auth.js";
import { conflict, notFound } from "../../utils/errors.js";
import { idParams, lookupUser, optionalText, pageFacet, pagination, toPage } from "../../utils/query.js";
import { notify, notifyAdmins } from "../notifications/notifications.service.js";
import { assertOwnDocument } from "../uploads/uploads.routes.js";

export const applicationsRouter = Router();

export const businessFields = {
  businessName: z.string().trim().min(3, "Business name must be at least 3 characters.").max(60),
  businessDescription: z.string().trim().min(20, "Tell us more, at least 20 characters.").max(600),
};
const applicationBody = z.object({
  ...businessFields,
  nidOrDocument: z.string("Please upload your NID or business document."),
});

/**
 * Buyers apply here to become sellers. People who registered as sellers use it to add their
 * document while pending, or to apply again after a rejection.
 */
applicationsRouter.post("/", ...shopperOnly, async (req, res) => {
  const user = currentUser(req);
  const body = applicationBody.parse(req.body);
  if (user.role === "seller" && user.sellerStatus === "approved") throw conflict("You are already an approved seller.");
  await assertOwnDocument(body.nidOrDocument, user._id);

  await collections.sellerApplications.updateOne(
    { userId: user._id, status: "pending" },
    { $set: body, $setOnInsert: { reviewedBy: null, reviewedAt: null, createdAt: new Date() } },
    { upsert: true },
  );
  if (user.role === "seller") {
    await collections.users.updateOne(
      { _id: user._id },
      { $set: { sellerStatus: "pending", businessName: body.businessName, businessDescription: body.businessDescription } },
    );
  }
  await notifyAdmins({
    type: "application",
    title: "Seller application",
    message: `${user.name} applied to sell as "${body.businessName}".`,
    link: "/dashboard/admin/sellers",
  });
  res.status(201).json({ message: "Application submitted." });
});

applicationsRouter.get("/mine", ...shopperOnly, async (req, res) => {
  res.json(await collections.sellerApplications.findOne({ userId: currentUser(req)._id }, { sort: { createdAt: -1 } }));
});

applicationsRouter.get("/manage", ...adminOnly, async (req, res) => {
  const query = z
    .object({ status: optionalText.pipe(z.enum(["pending", "approved", "rejected"]).optional()), ...pagination })
    .parse(req.query);
  const [result] = await collections.sellerApplications
    .aggregate<{ items: SellerApplication[]; total: number }>([
      { $match: query.status ? { status: query.status } : {} },
      { $sort: { createdAt: -1 } },
      ...pageFacet(query.page, query.limit, lookupUser("userId", "user", ["email", "phone", "createdAt"])),
    ])
    .toArray();
  res.json(toPage(result?.items ?? [], result?.total ?? 0, query.page, query.limit));
});

applicationsRouter.patch("/manage/:id/review", ...adminOnly, async (req, res) => {
  const { id } = idParams.parse(req.params);
  const { decision } = z.object({ decision: z.enum(["approved", "rejected"]) }).parse(req.body);

  const application = await inTransaction(async (session) => {
    const reviewed = await collections.sellerApplications.findOneAndUpdate(
      { _id: id, status: "pending" },
      { $set: { status: decision, reviewedBy: currentUser(req)._id, reviewedAt: new Date() } },
      { session },
    );
    if (!reviewed) throw conflict("This application has already been reviewed.");

    const applicant = await collections.users.findOne({ _id: reviewed.userId }, { session });
    if (!applicant) throw notFound("Applicant");
    const changes: Partial<User> =
      decision === "approved"
        ? {
            role: "seller",
            sellerStatus: "approved",
            businessName: reviewed.businessName,
            businessDescription: reviewed.businessDescription,
          }
        : // A rejected buyer stays a buyer. Someone who registered as a seller is marked rejected.
          applicant.role === "seller"
          ? { sellerStatus: "rejected" }
          : {};
    await collections.users.updateOne({ _id: applicant._id }, { $set: { ...changes, updatedAt: new Date() } }, { session });
    return reviewed;
  });

  await notify(application.userId, {
    type: "application",
    title: decision === "approved" ? "You are now a verified seller" : "Seller application not approved",
    message:
      decision === "approved"
        ? "Your application was approved. Create your first listing."
        : "Your seller application was not approved. Check your details and apply again.",
    link: decision === "approved" ? "/dashboard/seller" : "/become-seller",
  });
  res.json({ message: `Application ${decision}.` });
});
