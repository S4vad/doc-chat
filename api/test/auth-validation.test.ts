import assert from "node:assert/strict";
import test from "node:test";
import { loginSchema, signupSchema } from "../src/auth-validation";

test("signup accepts a valid email and an eight-character password", () => {
  assert.deepEqual(signupSchema.parse({ email: "USER@example.com", password: "password" }), {
    email: "user@example.com",
    password: "password",
  });
});

test("signup rejects passwords shorter than eight characters", () => {
  assert.equal(signupSchema.safeParse({ email: "user@example.com", password: "short" }).success, false);
});

test("login rejects invalid email and too-short password", () => {
  assert.equal(loginSchema.safeParse({ email: "invalid", password: "short" }).success, false);
});
