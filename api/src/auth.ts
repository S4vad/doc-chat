import { Router, type Response } from "express";
import rateLimit from "express-rate-limit";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { pool } from "./db";
import { loginSchema, signupSchema } from "./auth-validation";
import { getJwtSecret, requireAuth } from "./require-auth";

const auth = Router();
const cookieName = "token";
const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

auth.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
  }),
);

function setAuthCookie(res: Response, userId: string): void {
  const token = jwt.sign({ sub: userId }, getJwtSecret(), { expiresIn: "7d" });
  res.cookie(cookieName, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: sevenDaysMs,
    path: "/",
  });
}

function validationError(error: z.ZodError): { error: string; details: z.ZodIssue[] } {
  return { error: "Invalid request", details: error.issues };
}

auth.post("/signup", async (req, res, next) => {
  const parsed = signupSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json(validationError(parsed.error));
    return;
  }

  try {
    const passwordHash = await bcrypt.hash(parsed.data.password, 12);
    const result = await pool.query<{ id: string; email: string }>(
      "INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email",
      [parsed.data.email, passwordHash],
    );
    const user = result.rows[0];
    setAuthCookie(res, user.id);
    res.status(201).json({ user });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "23505"
    ) {
      res.status(409).json({ error: "An account with this email already exists" });
      return;
    }
    next(error);
  }
});

auth.post("/login", async (req, res, next) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json(validationError(parsed.error));
    return;
  }

  try {
    const result = await pool.query<{ id: string; email: string; password_hash: string }>(
      "SELECT id, email, password_hash FROM users WHERE email = $1",
      [parsed.data.email],
    );
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(parsed.data.password, user.password_hash))) {
      res.status(401).json({ error: "Invalid email or password" });
      return;
    }
    setAuthCookie(res, user.id);
    res.json({ user: { id: user.id, email: user.email } });
  } catch (error) {
    next(error);
  }
});

auth.post("/logout", (_req, res) => {
  res.clearCookie(cookieName, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
  });
  res.status(204).end();
});

auth.get("/me", requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query<{ id: string; email: string }>(
      "SELECT id, email FROM users WHERE id = $1",
      [req.userId!],
    );
    const user = result.rows[0];
    if (!user) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    res.json({ user });
  } catch (error) {
    next(error);
  }
});

export default auth;
