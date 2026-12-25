import type { ErrorRequestHandler, RequestHandler } from "express";
import { MongoServerError } from "mongodb";
import { ZodError } from "zod";
import { AppError } from "../utils/errors.js";

export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json({ message: `No route for ${req.method} ${req.path}` });
};

export const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error instanceof AppError) {
    res.status(error.status).json({ message: error.message, code: error.code });
    return;
  }
  if (error instanceof ZodError) {
    const errors = Object.fromEntries(error.issues.map((issue) => [issue.path.join("."), issue.message]));
    res.status(400).json({ message: error.issues[0]?.message ?? "Invalid input.", errors });
    return;
  }
  if (error instanceof MongoServerError && error.code === 11000) {
    res.status(409).json({ message: "That record already exists." });
    return;
  }
  // Errors raised by Express itself: malformed JSON, body too large and so on.
  if (typeof error?.status === "number" && error.status < 500) {
    const message = error.status === 413 ? "That file is too large." : "The request could not be read.";
    res.status(error.status).json({ message });
    return;
  }
  console.error(error);
  res.status(500).json({ message: "Something went wrong on our side. Please try again." });
};
