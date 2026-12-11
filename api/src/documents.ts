import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { pool } from "./db";
import {
  ensureUploadDirectory,
  processDocumentVersion,
  type DocumentFormat,
} from "./document-processing";
import { requireAuth } from "./require-auth";

const router = Router();
const uploadDirectory = process.env.UPLOAD_DIR ?? "/app/uploads";
const maxFileSize = 25 * 1024 * 1024;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: maxFileSize, files: 1 },
});
const replacementSchema = z.string().uuid();

function getFormat(fileName: string, data: Buffer): DocumentFormat | undefined {
  const extension = extname(fileName).toLowerCase();
  const expectedFormats: Record<string, DocumentFormat> = {
    ".pdf": "pdf",
    ".docx": "docx",
    ".txt": "txt",
    ".md": "md",
  };
  const expectedFormat = expectedFormats[extension];
  if (!expectedFormat) return undefined;

  const pdfHeader = data.subarray(0, 1_024).includes(Buffer.from("%PDF-"));
  const isZip = data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const isDocx =
    isZip &&
    data.includes(Buffer.from("[Content_Types].xml")) &&
    data.includes(Buffer.from("word/document.xml"));
  let actualType: "pdf" | "docx" | "text" | undefined;

  if (pdfHeader) actualType = "pdf";
  else if (isDocx) actualType = "docx";
  else {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
      if (!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) {
        actualType = "text";
      }
    } catch {
      return undefined;
    }
  }

  const matchesExtension =
    (expectedFormat === "pdf" && actualType === "pdf") ||
    (expectedFormat === "docx" && actualType === "docx") ||
    ((expectedFormat === "txt" || expectedFormat === "md") && actualType === "text");
  return matchesExtension ? expectedFormat : undefined;
}

function safeDocumentName(fileName: string): string {
  return basename(fileName.split(/[\\/]/).pop() ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
}

router.post("/", requireAuth, (req, res, next) => {
  upload.single("file")(req, res, (error: unknown) => {
    if (error instanceof multer.MulterError) {
      res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: error.message });
      return;
    }
    if (error) {
      next(error);
      return;
    }
    next();
  });
}, async (req, res, next) => {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  const file = req.file;
  if (!file) {
    res.status(400).json({ error: "A document file is required" });
    return;
  }
  const documentName = safeDocumentName(file.originalname);
  if (!documentName) {
    res.status(400).json({ error: "The document must have a file name" });
    return;
  }
  const format = getFormat(documentName, file.buffer);
  if (!format) {
    res.status(400).json({ error: "Upload a valid PDF, DOCX, TXT, or MD file" });
    return;
  }

  const replaceValue = req.body?.replaceDocumentId;
  const parsedReplacement = replaceValue === undefined
    ? undefined
    : replacementSchema.safeParse(replaceValue);
  if (parsedReplacement && !parsedReplacement.success) {
    res.status(400).json({ error: "replaceDocumentId must be a valid document ID" });
    return;
  }

  const filePath = join(uploadDirectory, randomUUID());
  const client = await pool.connect();
  let storedFile = false;
  try {
    await client.query("BEGIN");
    let documentId: string;
    let version: number;
    if (parsedReplacement?.success) {
      const document = await client.query<{ id: string }>(
        "SELECT id FROM documents WHERE id = $1 AND user_id = $2 FOR UPDATE",
        [parsedReplacement.data, userId],
      );
      if (!document.rows[0]) {
        await client.query("ROLLBACK");
        res.status(404).json({ error: "Document not found" });
        return;
      }
      documentId = document.rows[0].id;
      const latestVersion = await client.query<{ version: number }>(
        "SELECT COALESCE(MAX(version), 0) AS version FROM document_versions WHERE document_id = $1 AND user_id = $2",
        [documentId, userId],
      );
      version = latestVersion.rows[0].version + 1;
    } else {
      const document = await client.query<{ id: string }>(
        "INSERT INTO documents (user_id, name) VALUES ($1, $2) RETURNING id",
        [userId, documentName],
      );
      documentId = document.rows[0].id;
      version = 1;
    }

    await ensureUploadDirectory(filePath);
    await writeFile(filePath, file.buffer, { flag: "wx" });
    storedFile = true;
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO document_versions (document_id, user_id, version, is_active, file_path, status)
       VALUES ($1, $2, $3, false, $4, 'processing')
       RETURNING id`,
      [documentId, userId, version, filePath],
    );
    await client.query("COMMIT");

    res.status(202).json({ versionId: inserted.rows[0].id });
    setImmediate(() => {
      void processDocumentVersion({
        documentId,
        versionId: inserted.rows[0].id,
        userId,
        filePath,
        format,
        documentName,
      });
    });
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error("Could not roll back document upload", rollbackError);
    }
    if (storedFile) {
      try {
        await unlink(filePath);
      } catch (unlinkError) {
        console.error("Could not remove an unregistered document upload", unlinkError);
      }
    }
    next(error);
  } finally {
    client.release();
  }
});

router.get("/", requireAuth, async (req, res, next) => {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  try {
    const result = await pool.query(
      `SELECT d.id, d.name, d.created_at,
              v.id AS version_id, v.version, v.status, v.error,
              v.page_count, v.summary
       FROM documents d
       LEFT JOIN LATERAL (
         SELECT id, version, status, error, page_count, summary
         FROM document_versions
         WHERE document_id = d.id AND user_id = $1
         ORDER BY is_active DESC, version DESC
         LIMIT 1
       ) v ON true
       WHERE d.user_id = $1
       ORDER BY d.created_at DESC`,
      [userId],
    );
    res.json({
      documents: result.rows.map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
        version: row.version_id
          ? {
              id: row.version_id,
              version: row.version,
              status: row.status,
              error: row.error,
              page_count: row.page_count,
              summary: row.summary,
            }
          : null,
      })),
    });
  } catch (error) {
    next(error);
  }
});

router.get("/:id", requireAuth, async (req, res, next) => {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  if (!replacementSchema.safeParse(req.params.id).success) {
    res.status(404).json({ error: "Document not found" });
    return;
  }

  try {
    const result = await pool.query(
      `SELECT d.id, d.name, d.created_at,
              v.id AS version_id, v.version, v.status, v.error,
              v.page_count, v.summary
       FROM documents d
       LEFT JOIN LATERAL (
         SELECT id, version, status, error, page_count, summary
         FROM document_versions
         WHERE document_id = d.id AND user_id = $2
         ORDER BY is_active DESC, version DESC
         LIMIT 1
       ) v ON true
       WHERE d.id = $1 AND d.user_id = $2`,
      [req.params.id, userId],
    );
    const row = result.rows[0];
    if (!row) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    res.json({
      document: {
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
        version: row.version_id
          ? {
              id: row.version_id,
              version: row.version,
              status: row.status,
              error: row.error,
              page_count: row.page_count,
              summary: row.summary,
            }
          : null,
      },
    });
  } catch (error) {
    next(error);
  }
});

router.delete("/:id", requireAuth, async (req, res, next) => {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  if (!replacementSchema.safeParse(req.params.id).success) {
    res.status(404).json({ error: "Document not found" });
    return;
  }

  const client = await pool.connect();
  let filePaths: string[] = [];
  let committed = false;
  try {
    await client.query("BEGIN");
    const document = await client.query<{ id: string }>(
      "SELECT id FROM documents WHERE id = $1 AND user_id = $2 FOR UPDATE",
      [req.params.id, userId],
    );
    if (!document.rows[0]) {
      await client.query("ROLLBACK");
      res.status(404).json({ error: "Document not found" });
      return;
    }
    const files = await client.query<{ file_path: string }>(
      "SELECT file_path FROM document_versions WHERE document_id = $1 AND user_id = $2",
      [req.params.id, userId],
    );
    filePaths = files.rows.map((row) => row.file_path);
    await client.query(
      `UPDATE messages m
       SET content = '[This answer was removed because its source document was deleted.]'
       WHERE m.user_id = $2 AND m.role = 'assistant'
         AND EXISTS (
           SELECT 1
           FROM citations c
           JOIN chunks ch ON ch.id = c.chunk_id
           JOIN document_versions v ON v.id = ch.version_id
           WHERE c.message_id = m.id AND v.document_id = $1 AND v.user_id = $2
         )`,
      [req.params.id, userId],
    );
    await client.query("DELETE FROM documents WHERE id = $1 AND user_id = $2", [
      req.params.id,
      userId,
    ]);
    await client.query("COMMIT");
    committed = true;

    for (const filePath of filePaths) {
      try {
        await unlink(filePath);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
    }
    res.status(204).end();
  } catch (error) {
    if (!committed) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Could not roll back document deletion", rollbackError);
      }
    }
    next(error);
  } finally {
    client.release();
  }
});

export default router;
