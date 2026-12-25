import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { chat } from "./assistant.service.js";

export const assistantRouter = Router();

const chatBody = z.object({
  messages: z
    .array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().trim().min(1).max(4000) }))
    .min(1)
    .max(20)
    .refine((messages) => messages.at(-1)?.role === "user", "Send a message first.")
    .refine((messages) => (messages.at(-1)?.text.length ?? 0) <= 500, "Keep your message under 500 characters."),
});

// Open to visitors, so it has its own tighter limit to protect the AI quota.
assistantRouter.post(
  "/chat",
  rateLimit({
    windowMs: 60_000,
    limit: 12,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { message: "You are sending messages quickly. Please wait a moment." },
  }),
  async (req, res) => {
    res.json(await chat(chatBody.parse(req.body).messages));
  },
);
