import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  embed: vi.fn(),
  embedQuery: vi.fn(),
  chatCreate: vi.fn(),
}));

vi.mock("../src/llm", () => ({
  embed: mocks.embed,
  embedQuery: mocks.embedQuery,
  llm: { chat: { completions: { create: mocks.chatCreate } } },
}));

function fakeEmbedding(text: string): number[] {
  const vector = Array<number>(384).fill(0);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let hash = 2166136261;
    for (let index = 0; index < word.length; index++) {
      hash = Math.imul(hash ^ word.charCodeAt(index), 16777619);
    }
    vector[(hash >>> 0) % vector.length] += 1;
  }
  return vector.concat(vector);
}

const redactedAnswer = "[This answer was removed because its source document was deleted.]";
const createdUserIds: string[] = [];
let app: typeof import("../src/index").app;
let pool: typeof import("../src/db").pool;
let uploadDir: string;

function authCookie(userId: string): string {
  const token = jwt.sign({ sub: userId }, process.env.JWT_SECRET!);
  return `token=${token}`;
}

async function createUser(email: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    "INSERT INTO users (email, password_hash) VALUES ($1, 'test') RETURNING id",
    [email],
  );
  const userId = result.rows[0].id;
  createdUserIds.push(userId);
  return userId;
}

async function uploadDocument(
  userId: string,
  text: string,
  replaceDocumentId?: string,
): Promise<{ documentId: string; versionId: string }> {
  let upload = request(app)
    .post("/documents")
    .set("Cookie", authCookie(userId))
    .attach("file", Buffer.from(text), "source.txt");
  if (replaceDocumentId) upload = upload.field("replaceDocumentId", replaceDocumentId);

  const response = await upload.expect(202);
  const result = await pool.query<{ document_id: string }>(
    "SELECT document_id FROM document_versions WHERE id = $1",
    [response.body.versionId],
  );
  return { documentId: result.rows[0].document_id, versionId: response.body.versionId };
}

async function waitForReady(versionId: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const result = await pool.query<{ status: string; error: string | null }>(
      "SELECT status, error FROM document_versions WHERE id = $1",
      [versionId],
    );
    if (result.rows[0]?.status === "ready") return;
    if (result.rows[0]?.status === "failed") {
      throw new Error(`Document processing failed: ${result.rows[0].error}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for version ${versionId}`);
}

beforeAll(async () => {
  process.env.DATABASE_URL ??= "postgres://app:app@127.0.0.1:5432/docchat";
  process.env.JWT_SECRET = "integration-test-secret";
  process.env.CHAT_MODEL = "integration-test";
  process.env.MIN_SIMILARITY = "0.9";
  uploadDir = await mkdtemp(join(tmpdir(), "doc-chat-test-"));
  process.env.UPLOAD_DIR = uploadDir;

  ({ app } = await import("../src/index"));
  ({ pool } = await import("../src/db"));
  const { initializeDatabase } = await import("../src/db");
  await initializeDatabase();
});

afterEach(async () => {
  if (createdUserIds.length > 0) {
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUserIds.splice(0)]);
  }
});

afterAll(async () => {
  await pool.end();
  await rm(uploadDir, { recursive: true, force: true });
});

beforeEach(() => {
  mocks.embed.mockImplementation(async (texts: string[]) => texts.map(fakeEmbedding));
  mocks.embedQuery.mockImplementation(async (text: string) => fakeEmbedding(text));
  mocks.chatCreate.mockImplementation(async (options: { stream?: boolean }) => {
    if (!options.stream) {
      return { choices: [{ message: { content: "A brief summary." } }] };
    }
    return {
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: "The source says this [1]." } }] };
      },
    };
  });
});

describe("document privacy, versions, and deletion", () => {
  it("does not expose another user's document, conversation, or chunks", async () => {
    const userA = await createUser("owner@example.test");
    const userB = await createUser("other@example.test");
    const { documentId } = await uploadDocument(userA, "private secret ALPHA");
    const { rows: conversations } = await pool.query<{ id: string }>(
      "INSERT INTO conversations (user_id, title) VALUES ($1, 'private') RETURNING id",
      [userA],
    );
    await waitForReady(
      (await pool.query<{ id: string }>(
        "SELECT id FROM document_versions WHERE document_id = $1",
        [documentId],
      )).rows[0].id,
    );

    await request(app).get(`/documents/${documentId}`).set("Cookie", authCookie(userB)).expect(404);
    await request(app)
      .get(`/conversations/${conversations[0].id}`)
      .set("Cookie", authCookie(userB))
      .expect(404);
    await request(app)
      .delete(`/documents/${documentId}`)
      .set("Cookie", authCookie(userB))
      .expect(404);

    const { retrieve } = await import("../src/retrieve");
    const hits = await retrieve(userB, fakeEmbedding("private secret"), "private secret");
    expect(hits).toEqual([]);
    await request(app).get(`/documents/${documentId}`).set("Cookie", authCookie(userA)).expect(200);
  });

  it("retrieves only the active version after a replacement upload", async () => {
    const userId = await createUser("versions@example.test");
    const first = await uploadDocument(userId, "code ALPHA");
    await waitForReady(first.versionId);
    const second = await uploadDocument(userId, "code BRAVO", first.documentId);
    await waitForReady(second.versionId);

    const { retrieve } = await import("../src/retrieve");
    const hits = await retrieve(userId, fakeEmbedding("code ALPHA"), "code ALPHA");
    expect(hits.some((hit) => hit.content.includes("ALPHA"))).toBe(false);
    expect(hits.some((hit) => hit.content.includes("BRAVO"))).toBe(true);

    const oldVersion = await pool.query<{ is_active: boolean; chunk_count: string }>(
      `SELECT v.is_active, COUNT(ch.id)::text AS chunk_count
       FROM document_versions v
       LEFT JOIN chunks ch ON ch.version_id = v.id
       WHERE v.id = $1 GROUP BY v.id`,
      [first.versionId],
    );
    expect(oldVersion.rows[0]).toEqual({ is_active: false, chunk_count: "1" });
  });

  it("redacts cited answers and removes document chunks and files", async () => {
    const userId = await createUser("delete@example.test");
    const { documentId, versionId } = await uploadDocument(userId, "source for deletion");
    await waitForReady(versionId);
    const version = await pool.query<{ file_path: string }>(
      "SELECT file_path FROM document_versions WHERE id = $1",
      [versionId],
    );
    const chunk = await pool.query<{ id: string }>(
      "SELECT id FROM chunks WHERE version_id = $1",
      [versionId],
    );
    const conversation = await pool.query<{ id: string }>(
      "INSERT INTO conversations (user_id, title) VALUES ($1, 'delete') RETURNING id",
      [userId],
    );
    const message = await pool.query<{ id: string }>(
      `INSERT INTO messages (conversation_id, user_id, role, content)
       VALUES ($1, $2, 'assistant', 'A cited answer [1].') RETURNING id`,
      [conversation.rows[0].id, userId],
    );
    await pool.query(
      "INSERT INTO citations (message_id, n, chunk_id) VALUES ($1, 1, $2)",
      [message.rows[0].id, chunk.rows[0].id],
    );

    await request(app)
      .delete(`/documents/${documentId}`)
      .set("Cookie", authCookie(userId))
      .expect(204);

    const deletedChunk = await pool.query("SELECT id FROM chunks WHERE id = $1", [chunk.rows[0].id]);
    const deletedMessage = await pool.query<{ content: string }>(
      "SELECT content FROM messages WHERE id = $1",
      [message.rows[0].id],
    );
    const deletedCitation = await pool.query<{ chunk_id: string | null }>(
      "SELECT chunk_id FROM citations WHERE message_id = $1",
      [message.rows[0].id],
    );
    expect(deletedChunk.rowCount).toBe(0);
    expect(deletedMessage.rows[0].content).toBe(redactedAnswer);
    expect(deletedCitation.rows[0].chunk_id).toBeNull();
    await expect(import("node:fs/promises").then(({ access }) => access(version.rows[0].file_path)))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses questions without matching chunks without calling chat", async () => {
    const userId = await createUser("refusal@example.test");
    mocks.chatCreate.mockClear();
    const response = await request(app)
      .post("/chat")
      .set("Cookie", authCookie(userId))
      .send({ question: "What is in the unrelated document?" })
      .expect(200);

    expect(response.text).toContain("I couldn't find this in your documents.");
    expect(mocks.chatCreate).not.toHaveBeenCalled();
  });
});
