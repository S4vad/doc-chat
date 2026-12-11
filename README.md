# Chat With Your Documents

Chat With Your Documents is a private, source-cited document Q&A app built with Next.js, Express, PostgreSQL, and pgvector.
Upload supported documents, ask questions in plain language, and see the document and page behind each answer.

## Run it

1. Get a free Gemini API key at [Google AI Studio](https://aistudio.google.com/).
2. From the repository root, copy the example environment file:

   ```sh
   cp .env.example .env
   ```

   In PowerShell, use `Copy-Item .env.example .env`.
3. Edit `.env`: set `LLM_API_KEY` to your Gemini key and replace `JWT_SECRET` with a long, random secret.
4. Start the app:

   ```sh
   docker compose up --build
   ```

5. Open [http://localhost:3000](http://localhost:3000).

The API initializes the database schema on startup. Docker Compose starts PostgreSQL with pgvector, the API, and the web app.

> **Note:** Google retires Gemini model names. If uploads or answers fail with a 404, pick a current flash model in AI Studio and set `CHAT_MODEL` in `.env`.

## How it works

```mermaid
flowchart LR
    U[Upload] --> P[Parse]
    P --> C[Chunk]
    C --> E[Embed]
    E --> V[(PostgreSQL + pgvector)]

    Q[Question] --> H[Hybrid search]
    V --> H
    H --> R{Refusal gate}
    R -->|Evidence found| L[LLM]
    R -->|No evidence| F[Refusal]
    L --> CC[Citation check]
    CC --> A[Answer with sources]
    F --> A
```

- PDF text is extracted page by page; table cells on the same line are kept together.
- Each page is split into overlapping chunks, then embedded through Gemini and stored with its page number.
- Each document gets a short AI summary after upload, so users can see what is in documents written by other people.
- Retrieval combines vector similarity and PostgreSQL full-text search, and searches only the signed-in user's active document versions.
- If retrieved evidence is missing or below the configured similarity threshold (without a keyword match), the app refuses rather than asking the chat model.
- The chat model receives retrieved sources as untrusted text; returned citation numbers are checked against those sources before the answer is saved and shown.

## Decisions and trade-offs

- **Refuse rather than guess, enforced in code.** Users said a wrong answer is worse than no answer. If no retrieved chunk is similar enough, the LLM is never called. After the LLM answers, the server removes any citation that does not point to a real retrieved source, and if none remain, the answer is replaced with "I couldn't find this in your documents." Trade-off: it sometimes refuses questions it could have answered.
- **Hybrid search (vector + keyword).** Contracts and manuals use exact terms like clause numbers and product codes that meaning-based search can miss, so PostgreSQL full-text search runs alongside pgvector and the results are merged with Reciprocal Rank Fusion.
- **Versions enforced by the database.** Each document has versions with an `is_active` flag and a unique index, so two versions of one document can never both be searched.
- **Delete means gone.** Deleting a document removes the file, all versions and all chunks in one transaction. Citations store only a pointer, never document text, and past answers that used the document are redacted.
- **PostgreSQL + pgvector only.** One database for users, documents, chats and vectors keeps the system simple and starts with one command.
- **Gemini via an OpenAI-compatible API.** Free for development; switching provider is a config change (base URL, key and model names).

## What I chose not to build, and why

- **OCR for scanned PDFs:** needs a separate OCR pipeline; the app shows a clear error when a PDF has no text.
- **Sharing and teams:** privacy was the priority, and sharing adds permission complexity.
- **Excel/CSV files, a re-ranking model, cloud file storage, email verification and password reset:** useful, but out of scope.

## Biggest risks

- The LLM can still misread a correctly cited source; users can open the exact source text to check.
- Complex tables (merged cells, tables split across pages) may parse imperfectly.
- Prompt injection from documents written by others is reduced (sources are marked as untrusted and the LLM has no tools), not eliminated.
- The Gemini free tier may use submitted text to improve Google's products. Production needs a paid tier or a self-hosted model.
- Uploaded files are stored on local disk without encryption at rest.
- The similarity threshold was tuned on a small set of documents.
- Google retires model names, which breaks the app until `CHAT_MODEL` is updated (this happened during development).

## Testing

Start PostgreSQL first with `docker compose up db`, then run the API tests from `api/`:

```sh
npm test
```

The tests cover authentication input validation, document and conversation privacy between users, retrieval from only the active version after replacement, hard deletion and redaction of cited answers, and refusal when no matching evidence is found. The integration tests use PostgreSQL and mock Gemini calls; point them at a dedicated test database, not your real data.

## AI setup

Built with GitHub Copilot (Agent mode). The rules file is `.github/copilot-instructions.md`; the main prompts and one place the AI was wrong are in [`docs/AI_SETUP.md`](docs/AI_SETUP.md).

