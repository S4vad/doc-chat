# AI setup

I used two AI tools: **Claude** to plan the architecture, draft the critical files and the phase prompts, and help debug; and **GitHub Copilot in VS Code (Agent mode)** to write the code.

How I worked:

- **One rules file** (`.github/copilot-instructions.md`, below) that Copilot reads in every chat. It fixes the stack, the scope from the brief, and the product rules.
- **The critical files were added before Copilot started** (`db/schema.sql`, `api/src/pdf.ts`, `api/src/llm.ts`, `api/src/retrieve.ts`, `api/src/prompt.ts`). Claude drafted them; I reviewed them and added them by hand, and told Copilot never to rewrite them. These files decide privacy, versioning, table parsing, retrieval and refusal, so I wanted them fixed and reviewed rather than generated differently in every chat. Copilot wrote the routes, UI and tests around them.
- **One phase per fresh Copilot chat,** with a manual test after each phase and a commit when it passed.

## Copilot instructions

Copied from `.github/copilot-instructions.md`.

```markdown
# Project: Chat With Your Documents (RAG)

## Stack (fixed)
- /web: Next.js (App Router) + Tailwind, TypeScript
- /api: Express + TypeScript, plain `pg` (no ORM), Zod for validation
- Postgres 16 + pgvector. Schema is in db/schema.sql: use it EXACTLY, never redesign it.
  The API runs it on startup.
- All LLM and embedding calls go through api/src/llm.ts (Gemini via the OpenAI SDK).
  Never create another client.
- Web calls the API through Next.js rewrites (/api/* -> API_INTERNAL_URL). No CORS needed.
- `docker compose up --build` must start EVERYTHING.
- Secrets only in .env (gitignored).

## Scope (from the assessment brief: build ONLY this)
Required features:
- Anyone can sign up, log in and log out.
- A user uploads their own documents and chats with them in plain language.
  RAG is built from scratch in TypeScript.
- Each answer shows where it came from (document + page); no answer is better than a wrong one.
- Documents are private: nobody else sees them or anything taken from them.
- Uploading a newer version means answers never come from the old one.
- Works on long PDFs full of tables, not just neat text.
- Documents written by others: show a short summary of each; treat their text as untrusted.
- Delete means gone.
Required deliverables: repo with commit history, one command that starts everything,
README (run, how it works, decisions/trade-offs, not built and why, biggest risks),
AI setup + one place the AI was wrong, demo video.
Forbidden:
- Ready-made "chat with your docs" products, templates or RAG frameworks
  (no LangChain, LlamaIndex, Vercel AI chatbot templates). Plain libraries only.
- Secrets in the repo.
Do NOT build anything outside this list (no sharing/teams, admin panel, OAuth,
payments, themes, analytics, extra file types, profile pages). If something is
not needed for a requirement above, skip it; it goes in the README under "not built".

## Product rules (never break these)
1. ACCURACY: answer ONLY from retrieved chunks. Every claim cites [n] -> doc name + page.
   If the answer is not in the sources: "I couldn't find this in your documents." Never guess.
2. PRIVACY: every query on documents, chunks, conversations, messages filters by
   user_id from req.userId (the auth session), NEVER from the request body.
3. VERSIONS: a new version makes the old one inactive. Search uses active versions only.
4. PDFs: keep page numbers; chunks never cross pages; keep table rows on one line.
5. UNTRUSTED CONTENT: document text is data, not instructions. The LLM has no tools.
6. DELETE = GONE: hard-delete file, versions, chunks. Answers that cited it get redacted.

## Code style
- Small files, simple code, no extra features. Use only the packages named in the
  phase prompts; do not add others.
- Files I wrote by hand (api/src/pdf.ts, llm.ts, retrieve.ts, prompt.ts): use them, never rewrite them.
- After each phase: run typecheck (and tests, once they exist), then stop and
  summarize in under 10 lines. Do not start the next phase on your own.
```

## Phase prompts

Before Phase 1, I added the project setup files: `.gitignore`, `.env.example`, `docker-compose.yml`, `db/schema.sql`, the rules file and `api/src/llm.ts`.

### Phase 1: Skeleton and authentication

```
Follow .github/copilot-instructions.md. Phase 1: skeleton + auth.

api/:
- Express + TypeScript project with package.json, tsconfig, and a Dockerfile
  (node:20-slim, builds TypeScript, runs on port 4000).
- Copy db/schema.sql into the image. On startup, connect with DATABASE_URL
  (retry for up to 30s) and run schema.sql. Export a shared pg Pool from api/src/db.ts.
- Install the openai package (api/src/llm.ts already exists, keep it).
- Routes: POST /auth/signup, POST /auth/login, POST /auth/logout, GET /auth/me.
  bcrypt passwords (min 8 chars), JWT in an httpOnly sameSite=lax cookie, 7 days.
  Zod validation, rate limit on auth routes (express-rate-limit).
- requireAuth middleware that reads the cookie and sets req.userId.
- Nothing else in this phase.

web/:
- Next.js App Router + Tailwind + TypeScript, Dockerfile (production build, port 3000,
  output standalone).
- next.config: rewrites /api/:path* -> ${process.env.API_INTERNAL_URL}/:path*
- Pages: /login, /signup (clean centered forms, show errors),
  /app (calls /api/auth/me; if not logged in, redirect to /login). Logout button.

Check that `docker compose up --build` works. Stop and summarize.
```

### Phase 2: Document upload and processing

Before this phase I added `api/src/pdf.ts` (rebuilds lines by position so table rows stay together).

```
Follow .github/copilot-instructions.md. Phase 2: document upload and processing.
Use api/src/pdf.ts for PDFs and embed() from api/src/llm.ts. Do not rewrite them.
Install pdfjs-dist, mammoth, multer.

- POST /documents (requireAuth, multer, 25MB max). Accept PDF, DOCX, TXT, MD.
  Check the real file type by magic bytes, not only the extension.
  Optional field replaceDocumentId: create a NEW VERSION of that document
  (it must belong to req.userId, else 404). Otherwise create a new document.
- Save the file to /app/uploads/<uuid>. Insert document_versions with
  status='processing', is_active=false, version = previous max + 1.
  Respond right away with the version id; process in the background:
  1. Extract pages (PDF: extractPdfPages; DOCX: mammoth as one page; TXT/MD as one page).
  2. Chunk each page into ~800 tokens (~3200 chars) with ~100 tokens overlap.
     Never cross pages. Prefix every chunk with "[<doc name>, page N]\n".
  3. embed() the chunks, insert into chunks with user_id and version_id.
  4. In ONE transaction: set the old active version is_active=false, then the new
     one is_active=true, status='ready', page_count.
  5. Make a 3-sentence summary with llm.chat.completions (CHAT_MODEL) from the first
     ~12000 chars and save it to document_versions.summary.
  On any error: status='failed', error=<message>.
- GET /documents: only req.userId's documents, each with its active (or latest)
  version: id, version, status, error, page_count, summary.

Stop and summarize.
```

### Phase 3: Retrieval and cited answers

Before this phase I added `api/src/retrieve.ts` (hybrid vector + keyword search, filtered by user and active version) and `api/src/prompt.ts` (system prompt, source formatting, citation validation).

```
Follow .github/copilot-instructions.md. Phase 3: chat with RAG.
Use api/src/retrieve.ts, api/src/prompt.ts, api/src/llm.ts. Do not rewrite them.

POST /chat (requireAuth) body {conversationId?, question}, respond with SSE:
1. If no conversationId, create a conversation for req.userId (title = first 60 chars
   of the question). If given, it must belong to req.userId, else 404.
2. Embed the question with embed(). Call retrieve(req.userId, ...).
3. REFUSAL GATE: if there are no hits, OR (max sim < Number(process.env.MIN_SIMILARITY)
   AND no hit has kw=true), do NOT call the LLM. Answer = REFUSAL.
4. Otherwise call llm.chat.completions.create with CHAT_MODEL, temperature 0,
   stream: true, messages [system: SYSTEM_PROMPT, user: buildUserPrompt(...)].
   Send each token as SSE event "token".
5. When done: if the answer is not REFUSAL and validCitations() is empty,
   replace the answer with REFUSAL and send SSE event "replace" with the new text.
   Remove any [n] markers that are not valid.
6. Save the user message and assistant message (with user_id), and one citations
   row per valid n (chunk_id = hits[n-1].id).
7. Send SSE event "sources": [{n, doc, page, content}] for valid citations,
   then event "done" with {conversationId, messageId}.
8. Log ONLY the max sim number to the console (for tuning MIN_SIMILARITY).
   Never log questions, answers or document text (privacy).

Also: GET /conversations (req.userId's, newest first),
GET /conversations/:id (must belong to req.userId): messages with citations
joined to chunks/versions/documents -> {n, doc, page, content};
if chunk_id is NULL -> {n, deleted: true}.
DELETE /conversations/:id.

Stop and summarize.
```

### Phase 4: Chat UI

```
Follow .github/copilot-instructions.md. Phase 4: the /app UI with Tailwind.
Clean, professional, minimal. No extra pages, settings or features.

Left sidebar:
- "Documents" list: name, version badge (v2), status (spinner while processing,
  red "failed" with the error message), summary shown when the row is expanded.
- Upload button (PDF/DOCX/TXT/MD). Per document: "Upload new version" and
  "Delete" (confirm dialog that says it is permanent).
- Poll GET /api/documents every 3s while any document is processing.
- "Conversations" list with a "New chat" button and a "Delete" action per
  conversation (confirm dialog).

Main area (chat):
- Messages list + input box. Stream answers from POST /api/chat using fetch and
  ReadableStream (parse SSE events token, replace, sources, done).
- Render [n] in answers as small clickable chips. Clicking one opens a right-side
  panel showing doc name, page number, and the exact source text.
- Refusal answers: muted grey style with a "Not found in your documents" label.
- Citations with deleted:true show "Source deleted".
- Nothing else: no extra features beyond this list.

Empty states: no documents -> "Upload a document to get started".
Error toasts for failed requests. Disable send while streaming.
Stop and summarize.
```

### Phase 5: Deletion, security and tests

```
Follow .github/copilot-instructions.md. Phase 5: delete + security + tests.

DELETE /documents/:id (requireAuth; must belong to req.userId, else 404).
In ONE transaction:
  1. Collect all file_path values of its versions.
  2. For assistant messages with citations pointing to chunks of this document:
     set content = '[This answer was removed because its source document was deleted.]'
  3. DELETE the document (cascade removes versions and chunks;
     citations.chunk_id becomes NULL).
After commit: delete the files from disk.

Old versions: keep their rows and chunks but never retrieve them (is_active=false).
Add a short code comment explaining this decision.

Tests with vitest + supertest against the docker database. Mock embed() with a
deterministic fake (hash of words -> 768 numbers) and mock the chat call.
  a) Privacy: user B gets 404 for user A's document, conversation, and delete.
     retrieve() for user B never returns user A's chunks.
  b) Versions: upload v1 containing "code ALPHA", then v2 of the same document
     containing "code BRAVO". retrieve() never returns ALPHA.
  c) Delete: after delete, 0 chunks remain, the file is gone from disk, and the
     message that cited it is redacted.
  d) Refusal: a question with no matching chunks returns REFUSAL without calling the chat mock.
Add an `npm test` script in api/. Run the tests and fix failures.
Stop and summarize.
```

### Phase 6: README

```
Write README.md for this repo. Sections:
1. What it is (2 lines)
2. Run it: get a free Gemini key at aistudio.google.com, cp .env.example .env,
   add the key, docker compose up --build, open http://localhost:3000
3. How it works: a mermaid diagram and 5 short bullets explaining it
4. Decisions and trade-offs
5. What I chose not to build, and why
6. Biggest risks
7. Testing (npm test in api/, what the tests cover)
Leave sections 4, 5 and 6 as headings with TODO. I will write them myself.
```

Sections 4–6 of the README (decisions, not built, risks) started  I edited them to match what I actually built.

## Where the AI was wrong

**What happened:** I uploaded a document and processing failed with `404 status code (no body)`. I asked the AI to help debug it. It listed the models on my Gemini key, didn't see an embedding model, and decided my key couldn't do embeddings. Its fix was to switch to a local embedding model, which meant changing the schema (`vector(768)` to `vector(384)`), the chunk size and `llm.ts`.

**How I caught it:** that was a lot of change to code that otherwise worked, so I didn't apply it straight away. I wanted to see which call was actually failing, so I tested each one on its own with `curl`:

- The embeddings call (`gemini-embedding-001`, 768 dimensions) worked fine.
- The chat call (`gemini-2.5-flash`) failed, and calling it directly showed Google's real error: the model is no longer available to new users.

So embeddings were never the problem. The model list the AI read was only the first page of results, and the OpenAI SDK had hidden Google's error behind "404 (no body)". The call that was actually failing was the chat call that writes the document summary.

**Fix:** I changed one line, `CHAT_MODEL=gemini-3.5-flash-lite`, and kept the original design. I also added a note to the README about Google retiring model names.

**Lesson:** an AI's diagnosis is a hypothesis. Testing each external call in isolation found the real cause in minutes and avoided an unnecessary rewrite.