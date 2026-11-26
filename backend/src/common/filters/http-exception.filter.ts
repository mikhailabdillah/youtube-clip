import type { NextFunction, Request, Response } from "express";
import { HttpException } from "../exceptions/http.exception.js";

/** Express error middleware (Nest's exception filter). Express 5 forwards async handler errors here. */
export function httpExceptionFilter(err: unknown, _req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) return next(err);
  if (err instanceof HttpException) {
    return res.status(err.status).json({ error: err.message });
  }
  console.error("[http] Unhandled error:", err);
  res.status(500).json({ error: "Internal server error" });
}
