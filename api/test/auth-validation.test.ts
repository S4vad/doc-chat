import { describe, expect, it } from "vitest";
import { loginSchema, signupSchema } from "../src/auth-validation";

describe("auth validation", () => {
  it("accepts a valid email and an eight-character password", () => {
    expect(signupSchema.parse({ email: "USER@example.com", password: "password" })).toEqual({
      email: "user@example.com",
      password: "password",
    });
  });

  it("rejects passwords shorter than eight characters", () => {
    expect(signupSchema.safeParse({ email: "user@example.com", password: "short" }).success).toBe(false);
  });

  it("rejects invalid email and too-short password", () => {
    expect(loginSchema.safeParse({ email: "invalid", password: "short" }).success).toBe(false);
  });
});
