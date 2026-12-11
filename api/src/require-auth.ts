import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";

export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT_SECRET must be configured");
  }
  return secret;
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = req.cookies?.token;
  if (typeof token !== "string") {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  try {
    const payload = jwt.verify(token, getJwtSecret());
    const userId = typeof payload === "object" && payload !== null ? payload.sub : undefined;
    if (typeof userId !== "string") {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    req.userId = userId;
    next();
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    next(error);
  }
}
