import cookieParser from "cookie-parser";
import express, { type ErrorRequestHandler } from "express";
import auth from "./auth";
import { initializeDatabase, pool } from "./db";
import documents from "./documents";
import chat from "./chat";

export const app = express();
const port = Number(process.env.PORT ?? 4000);

app.use(express.json());
app.use(cookieParser());
app.get("/health", (_req, res) => res.json({ ok: true }));
app.use("/auth", auth);
app.use("/documents", documents);
app.use(chat);

const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: "Internal server error" });
};
app.use(handleError);

async function start(): Promise<void> {
  if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET must be configured");
  }
  await initializeDatabase();
  const server = app.listen(port, () => {
    console.log(`API listening on port ${port}`);
  });
  const shutdown = () => {
    server.close(() => {
      void pool.end();
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (require.main === module) {
  start().catch((error: unknown) => {
    console.error("API startup failed", error);
    process.exitCode = 1;
  });
}
