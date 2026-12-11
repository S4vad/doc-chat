import { Router, type Response } from "express";
import { z } from "zod";
import { pool } from "./db";
import { embedQuery, llm } from "./llm";
import { buildUserPrompt, REFUSAL, SYSTEM_PROMPT, validCitations } from "./prompt";
import { requireAuth } from "./require-auth";
import { retrieve } from "./retrieve";

const router = Router();
const chatSchema = z.object({
  conversationId: z.string().uuid().optional(),
  question: z.string().refine((value) => value.trim().length > 0),
});

function sendEvent(res: Response, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sendInternalError(res: Response): void {
  if (res.headersSent) {
    if (!res.destroyed) {
      sendEvent(res, "error", { error: "Internal server error" });
      res.end();
    }
    return;
  }
  res.status(500).json({ error: "Internal server error" });
}

router.post("/chat", requireAuth, async (req, res) => {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }

  const chatModel = process.env.CHAT_MODEL;
  const minSimilarity = Number(process.env.MIN_SIMILARITY);
  if (!chatModel || !Number.isFinite(minSimilarity)) {
    sendInternalError(res);
    return;
  }

  try {
    let conversationId = parsed.data.conversationId;
    if (conversationId) {
      const conversation = await pool.query<{ id: string }>(
        "SELECT id FROM conversations WHERE id = $1 AND user_id = $2",
        [conversationId, userId],
      );
      if (!conversation.rows[0]) {
        res.status(404).json({ error: "Conversation not found" });
        return;
      }
    } else {
      const conversation = await pool.query<{ id: string }>(
        "INSERT INTO conversations (user_id, title) VALUES ($1, $2) RETURNING id",
        [userId, parsed.data.question.slice(0, 60)],
      );
      conversationId = conversation.rows[0].id;
    }

    const embedding = await embedQuery(parsed.data.question);
    const hits = await retrieve(userId, embedding, parsed.data.question);
    const maxSim = Math.max(...hits.map((hit) => hit.sim ?? Number.NEGATIVE_INFINITY));
    console.log(maxSim);

    res.status(200);
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    res.flushHeaders();

    const hasKeywordHit = hits.some((hit) => hit.kw);
    let answer = "";
    if (hits.length === 0 || (maxSim < minSimilarity && !hasKeywordHit)) {
      answer = REFUSAL;
      sendEvent(res, "token", { token: answer });
    } else {
      const stream = await llm.chat.completions.create({
        model: chatModel,
        temperature: 0,
        stream: true,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: buildUserPrompt(parsed.data.question, hits) },
        ],
      });
      for await (const part of stream) {
        const token = part.choices[0]?.delta?.content;
        if (typeof token === "string" && token.length > 0) {
          answer += token;
          sendEvent(res, "token", { token });
        }
      }
    }

    let citationNumbers = validCitations(answer, hits.length);
    if (answer !== REFUSAL && citationNumbers.length === 0) {
      answer = REFUSAL;
      sendEvent(res, "replace", { text: answer });
      citationNumbers = [];
    } else {
      const valid = new Set(citationNumbers);
      const sanitizedAnswer = answer.replace(/\[(\d+)\]/g, (marker, number: string) =>
        valid.has(Number(number)) ? marker : "",
      );
      if (sanitizedAnswer !== answer) {
        answer = sanitizedAnswer;
        sendEvent(res, "replace", { text: answer });
      }
    }

    const client = await pool.connect();
    let messageId: string;
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', $3)",
        [conversationId, userId, parsed.data.question],
      );
      const assistantMessage = await client.query<{ id: string }>(
        "INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'assistant', $3) RETURNING id",
        [conversationId, userId, answer],
      );
      messageId = assistantMessage.rows[0].id;
      for (const n of citationNumbers) {
        await client.query(
          "INSERT INTO citations (message_id, n, chunk_id) VALUES ($1, $2, $3)",
          [messageId, n, hits[n - 1].id],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const sources = citationNumbers.map((n) => {
      const hit = hits[n - 1];
      return { n, doc: hit.doc, page: hit.page, content: hit.content };
    });
    sendEvent(res, "sources", sources);
    sendEvent(res, "done", { conversationId, messageId });
    res.end();
  } catch {
    sendInternalError(res);
  }
});

router.get("/conversations", requireAuth, async (req, res) => {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  try {
    const result = await pool.query(
      `SELECT id, title, created_at
       FROM conversations
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [userId],
    );
    res.json({
      conversations: result.rows.map((row) => ({
        id: row.id,
        title: row.title,
        createdAt: row.created_at,
      })),
    });
  } catch {
    sendInternalError(res);
  }
});

router.get("/conversations/:id", requireAuth, async (req, res) => {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  if (!z.string().uuid().safeParse(req.params.id).success) {
    res.status(404).json({ error: "Conversation not found" });
    return;
  }

  try {
    const conversation = await pool.query<{ id: string; title: string; created_at: Date }>(
      "SELECT id, title, created_at FROM conversations WHERE id = $1 AND user_id = $2",
      [req.params.id, userId],
    );
    const row = conversation.rows[0];
    if (!row) {
      res.status(404).json({ error: "Conversation not found" });
      return;
    }

    const result = await pool.query<{
      id: string;
      role: string;
      content: string;
      created_at: Date;
      citation_n: number | null;
      citation_chunk_id: string | null;
      chunk_id: string | null;
      doc: string | null;
      page: number | null;
      chunk_content: string | null;
    }>(
      `SELECT m.id, m.role, m.content, m.created_at,
              c.n AS citation_n, c.chunk_id AS citation_chunk_id,
              ch.id AS chunk_id, d.name AS doc, ch.page, ch.content AS chunk_content
       FROM messages m
       LEFT JOIN citations c ON c.message_id = m.id
       LEFT JOIN chunks ch ON ch.id = c.chunk_id AND ch.user_id = $2
       LEFT JOIN document_versions v ON v.id = ch.version_id AND v.user_id = $2
       LEFT JOIN documents d ON d.id = v.document_id AND d.user_id = $2
       WHERE m.conversation_id = $1 AND m.user_id = $2
       ORDER BY m.created_at,
                CASE m.role WHEN 'user' THEN 0 ELSE 1 END,
                c.n`,
      [row.id, userId],
    );

    const messages = new Map<string, {
      id: string;
      role: string;
      content: string;
      createdAt: Date;
      citations: Array<Record<string, string | number | boolean>>;
    }>();
    for (const message of result.rows) {
      let output = messages.get(message.id);
      if (!output) {
        output = {
          id: message.id,
          role: message.role,
          content: message.content,
          createdAt: message.created_at,
          citations: [],
        };
        messages.set(message.id, output);
      }
      if (message.citation_n !== null) {
        if (
          message.citation_chunk_id === null ||
          message.chunk_id === null ||
          message.doc === null ||
          message.page === null ||
          message.chunk_content === null
        ) {
          output.citations.push({ n: message.citation_n, deleted: true });
        } else {
          output.citations.push({
            n: message.citation_n,
            doc: message.doc,
            page: message.page,
            content: message.chunk_content,
          });
        }
      }
    }

    res.json({
      conversation: {
        id: row.id,
        title: row.title,
        createdAt: row.created_at,
      },
      messages: [...messages.values()],
    });
  } catch {
    sendInternalError(res);
  }
});

router.delete("/conversations/:id", requireAuth, async (req, res) => {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  if (!z.string().uuid().safeParse(req.params.id).success) {
    res.status(404).json({ error: "Conversation not found" });
    return;
  }

  try {
    const result = await pool.query(
      "DELETE FROM conversations WHERE id = $1 AND user_id = $2 RETURNING id",
      [req.params.id, userId],
    );
    if (!result.rows[0]) {
      res.status(404).json({ error: "Conversation not found" });
      return;
    }
    res.status(204).end();
  } catch {
    sendInternalError(res);
  }
});

export default router;
