import OpenAI from "openai";

export const llm = new OpenAI({
  apiKey: process.env.LLM_API_KEY,
  baseURL: process.env.LLM_BASE_URL,
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Free tier has rate limits: small batches + retry on 429.
export async function embed(texts: string[]): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += 20) {
    const batch = texts.slice(i, i + 20);
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await llm.embeddings.create({
          model: process.env.EMBED_MODEL!,
          input: batch,
          dimensions: Number(process.env.EMBED_DIM),
        });
        out.push(...res.data.map((d) => d.embedding));
        break;
      } catch (e: any) {
        if (e?.status === 429 && attempt < 5) {
          await sleep(2000 * 2 ** attempt);
          continue;
        }
        throw e;
      }
    }
  }
  return out;
}

export async function embedQuery(text: string): Promise<number[]> {
  const [embedding] = await embed([text]);
  if (!embedding) {
    throw new Error("Embedding service returned no query vector");
  }
  return embedding;
}