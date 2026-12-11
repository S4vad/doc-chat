import { pool } from "./db";

export type Hit = {
  id: string; content: string; page: number; doc: string;
  sim: number | null; kw: boolean;
};

export async function retrieve(
  userId: string, embedding: number[], query: string
): Promise<Hit[]> {
  const { rows } = await pool.query<Hit>(
    `WITH active AS (
       SELECT c.id, c.content, c.page, c.embedding, c.tsv, d.name AS doc
       FROM chunks c
       JOIN document_versions v ON v.id = c.version_id
       JOIN documents d ON d.id = v.document_id
       WHERE c.user_id = $1 AND v.is_active AND v.status = 'ready'
     ),
     vec AS (
       SELECT id, 1 - (embedding <=> $2::vector) AS sim,
              row_number() OVER (ORDER BY embedding <=> $2::vector) AS r
       FROM active ORDER BY embedding <=> $2::vector LIMIT 30
     ),
     kw AS (
       SELECT a.id, row_number() OVER (ORDER BY ts_rank_cd(a.tsv, q) DESC) AS r
       FROM active a, websearch_to_tsquery('english', $3) q
       WHERE a.tsv @@ q ORDER BY ts_rank_cd(a.tsv, q) DESC LIMIT 30
     )
     SELECT a.id, a.content, a.page, a.doc, vec.sim, (kw.id IS NOT NULL) AS kw
     FROM active a
     LEFT JOIN vec ON vec.id = a.id
     LEFT JOIN kw ON kw.id = a.id
     WHERE vec.id IS NOT NULL OR kw.id IS NOT NULL
     ORDER BY COALESCE(1.0/(60+vec.r),0) + COALESCE(1.0/(60+kw.r),0) DESC
     LIMIT 8`,
    [userId, JSON.stringify(embedding), query]
  );
  return rows;
}