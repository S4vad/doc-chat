import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Pool } from "pg";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL must be configured");
}

export const pool = new Pool({
  connectionString: databaseUrl,
  connectionTimeoutMillis: 1_000,
});

function loadSchema(): string {
  const candidates = process.env.SCHEMA_PATH
    ? [process.env.SCHEMA_PATH]
    : [
        resolve(process.cwd(), "db/schema.sql"),
        resolve(process.cwd(), "../db/schema.sql"),
        resolve(__dirname, "../../db/schema.sql"),
      ];
  const schemaPath = candidates.find((candidate) => existsSync(candidate));
  if (!schemaPath) {
    throw new Error(`Could not find db/schema.sql (checked: ${candidates.join(", ")})`);
  }
  return readFileSync(schemaPath, "utf8");
}

export async function initializeDatabase(): Promise<void> {
  const deadline = Date.now() + 30_000;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const client = await pool.connect();
      try {
        await client.query(loadSchema());
      } finally {
        client.release();
      }
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }

  throw new Error("Database was not ready and schema could not be applied within 30 seconds", {
    cause: lastError,
  });
}
