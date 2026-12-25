import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { notifyAdmins } from "../notifications/notifications.service.js";

export const contactRouter = Router();

/** Messages land in every admin's notification inbox. */
contactRouter.post(
  "/",
  rateLimit({
    windowMs: 10 * 60_000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { message: "You have sent several messages. Please try again later." },
  }),
  async (req, res) => {
    const body = z
      .object({
        name: z.string().trim().min(2, "Enter your name.").max(60),
        email: z.email("Enter a valid email address.").max(120),
        subject: z.string().trim().min(4, "Enter a subject.").max(100),
        message: z.string().trim().min(15, "Write at least 15 characters.").max(1500),
      })
      .parse(req.body);
    await notifyAdmins({
      type: "contact",
      title: `Contact: ${body.subject}`,
      message: `${body.name} (${body.email}): ${body.message}`,
    });
    res.status(201).json({ message: "Message sent." });
  },
);
