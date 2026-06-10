# DeepPipe — Architecture

This document describes the complete architecture of DeepPipe: every backend
module, the web frontend, and the end-to-end flow of control from uploading a
document, to searching it, to chatting about it with an AI. It also states
plainly what technologies are and are **not** used, so there is no ambiguity.

---

## 1. What DeepPipe is

DeepPipe is a self-contained document **indexing**, **full-text search**, and
**retrieval-augmented chat** application. It:

1. Accepts uploaded documents (PDF, Office, HTML, email, ZIP, plain text).
2. Extracts their text and metadata using its own pure-TypeScript parsers.
3. Stores and indexes them in a local SQLite full-text index.
4. Answers keyword searches with ranked, highlighted results.
5. Answers natural-language questions by retrieving relevant passages and
   sending them to an LLM (grounded, cited "chat with your documents").

The whole thing runs as a **single Node.js process** that serves both the REST
API and the web client. There is no separate database server, no message queue,
and no cloud dependency other than the optional LLM endpoint.

---

## 2. Technology choices — what we use and what we don't

### Used

| Concern | Technology | Notes |
|---|---|---|
| Language (engine) | **TypeScript** (ES2022, NodeNext, strict) | Compiled to ESM in `dist/` |
| Runtime | **Node.js >= 18** | Uses native `http`, `fs`, `zlib`, `crypto` |
| Storage + index | **SQLite** via **`better-sqlite3`** | Single file `data/deeppipe.db`, WAL mode |
| Full-text search | **SQLite FTS5** | `porter` stemming, `unicode61`, BM25 ranking |
| Language detection | **`franc`** | Pure-JS trigram model, no native bindings |
| Charset decoding | **`iconv-lite`** | For non-UTF-8 / legacy code pages |
| Stemming/tokenizing | **`natural`** (Porter) + custom word-breaker | Matches FTS5's `porter` tokenizer |
| HTTP server | **Node `http`** (zero framework) | No Express/Fastify/Koa |
| Frontend | **Vanilla ES modules** | No framework, no bundler, no build step |
| LLM transport | **OpenAI-compatible Chat Completions** over `fetch` | SSE streaming |

### NOT used (by deliberate design)

| Technology | Status | Why / what we use instead |
|---|---|---|
| **FAISS** | ❌ Not used | We do **lexical** (keyword/BM25) retrieval via SQLite FTS5, not vector similarity. There is no vector index. |
| **Vector embeddings** | ❌ Not used | No embedding model is called. Retrieval is purely term-based (see §6). |
| **LangChain / LlamaIndex** | ❌ Not used | The RAG context builder is hand-written (`src/chat/context-builder.ts`). |
| **A vector DB** (Pinecone, Weaviate, Chroma, pgvector, Qdrant) | ❌ Not used | All persistence is the single SQLite file. |
| **An ORM** (Prisma, TypeORM) | ❌ Not used | Hand-written, prepared SQL statements in the store. |
| **A web framework** (Express, Next, React, Vue) | ❌ Not used | Raw Node `http` + vanilla JS. |
| **A bundler** (Webpack, Vite, esbuild) | ❌ Not used | The frontend is served as plain files. |
| **External PDF/Office libraries** (pdf.js, mammoth, tika) | ❌ Not used | All format parsing is implemented in-house in `src/filters` and `src/storage`. |

> **Bottom line on FAISS:** DeepPipe does **not** use FAISS or any vector search.
> "Relevance" everywhere — both search and chat retrieval — comes from SQLite
> FTS5 BM25 scoring over stemmed terms. This is fast and dependency-light, at the
> cost of not understanding pure semantic similarity (synonyms with no shared
> keyword). §6 and §9 discuss the trade-off.

---

## 3. High-level component map

```
┌──────────────────────────────────────────────────────────────────────────┐
│                          Browser (public/)                                 │
│  index.html  ·  styles.css  ·  app.js   (vanilla ES module SPA)            │
│  Views: Search · Upload · Chat · Library                                   │
└───────────────┬───────────────────────────────────────────────┬──────────┘
                │ REST (JSON)                                     │ SSE (chat)
                ▼                                                 ▼
┌──────────────────────────────────────────────────────────────────────────┐
│                      HTTP server (server/server.mjs)                       │
│  Static files · /api/* routes · upload cap · .env loader · LLM proxy       │
└───────────────┬───────────────────────────────────────────────────────────┘
                │ in-process calls (Result<T,E>)
                ▼
┌──────────────────────────────────────────────────────────────────────────┐
│                    Pipeline orchestrator (src/orchestrator.ts)             │
│  ingestBytes · search · chatContext · listDocuments · removeDocument       │
└───┬───────────────────────┬───────────────────────────┬────────────────────┘
    │ extract               │ index / query             │ retrieve
    ▼                       ▼                           ▼
┌─────────────┐   ┌──────────────────────┐   ┌──────────────────────────┐
│ Extraction  │   │ Search layer         │   │ Chat / RAG               │
│ src/filters │   │ src/search           │   │ src/chat                 │
│ src/storage │   │  writer · parser ·   │   │  context-builder         │
│ src/text    │   │  planner · executor  │   │  (passage selection)     │
│ src/runtime │   │  index-store (SQLite)│   └──────────────────────────┘
└─────────────┘   └──────────┬───────────┘
                             ▼
                   ┌──────────────────────┐
                   │ data/deeppipe.db     │
                   │ SQLite + FTS5 (WAL)  │
                   └──────────────────────┘
```

---

## 4. The backend, module by module

All engine code lives under `src/` and is compiled to `dist/`. Two cross-cutting
conventions govern every module:

- **`Result<T, E>` never-throw contract** (`src/types.ts`). Fallible functions
  return `ok(value)` or `err(error)`; they do not throw. Callers branch on
  `.ok`. This makes error propagation explicit and keeps a single bad document
  from crashing a batch.
- **Structured error hierarchy** (`src/errors.ts`). Every failure is a subclass
  of `DeepPipeError` (`FormatError`, `EncodingError`, `QueryError`, `IOError`,
  …) carrying machine-readable codes and diagnostic fields.

### 4.1 Entry points & orchestration

| File | Role |
|---|---|
| `src/index.ts` | Public API barrel. Re-exports the supported surface (`openPipeline`, types, extractors, search, chat). |
| `src/orchestrator.ts` | The `Pipeline` façade. Owns an `IndexStore` and wires extraction → writer → executor → chat. Exposes `ingestBytes`, `ingestFile`, `ingestBatch`, `search`, `chatContext`, `listDocuments`, `getDocument`, `documentText`, `removeDocument`. Never throws; isolates per-document failures. |
| `src/types.ts` | Core domain types and the `Result` helpers (`ok`, `err`, `isOk`, `mapOk`, …). |
| `src/errors.ts` | The `DeepPipeError` hierarchy and stable error codes. |

### 4.2 Format detection & containers (`src/storage`)

| File | Role |
|---|---|
| `src/storage/format-detect.ts` | Identifies the format from **magic bytes** first, structure second, and file **extension** as a last resort. Distinguishes `pdf`, `ooxml`, `zip`, `compound`, `mime`, `html`, `rtf`, `text`. |
| `src/storage/zip-reader.ts` | Reads ZIP archives via the central directory; inflates entries on demand (raw DEFLATE). Also the physical layer for OOXML (`.docx/.xlsx/.pptx`). |
| `src/storage/cfb-reader.ts` | Reads Compound File Binary containers (`.doc/.xls/.ppt/.msg`): parses the header, FAT/mini-FAT chains, and the directory tree; exposes named streams. Read-only and defensive. |

### 4.3 Format filters (`src/filters`)

| File | Role |
|---|---|
| `src/filters/text-extractor.ts` | The convergence point. Detects format, dispatches to the right reader/filter, decodes to Unicode, detects language, returns a normalized `ExtractedDocument`. |
| `src/filters/pdf-filter.ts` | A complete in-house PDF text/metadata extractor: object scanning, stream decoding (FlateDecode/LZW/ASCII85/ASCIIHex with predictors), **encryption** (RC4, AESV2, AESV3), page-tree walking, content-stream operator interpretation (`Tj/TJ/'/"`), ToUnicode CMaps, and `/Info` metadata. |
| `src/filters/html-filter.ts` | Single-pass HTML text + metadata extraction (no DOM). Skips `<script>/<style>/<head>`, inserts block boundaries, decodes entities, harvests `<title>`/`<meta>`. |
| `src/filters/mime-filter.ts` | Parses RFC 822/MIME (`.eml/.mht`): header unfolding, RFC 2047 encoded-words, base64 / quoted-printable, recursive `multipart/*` (prefers `text/plain`, falls back to HTML filter). |

### 4.4 Text processing (`src/text`)

| File | Role |
|---|---|
| `src/text/charset-convert.ts` | Decodes arbitrary bytes to Unicode: BOM detection, heuristic charset classification, and conversion via Node decoders + `iconv-lite`. |
| `src/text/lang-detect.ts` | Detects the primary language as an ISO 639-1 code via `franc`, with a confidence score and an "undetermined" fallback. |
| `src/text/word-breaker.ts` | Tokenizes text: Unicode word-boundary splitting, normalization (lower-case, diacritic folding), optional stop-word filtering, and Porter stemming that **matches** FTS5's tokenizer so queries and documents agree. |

### 4.5 Binary runtime helpers (`src/runtime`)

These support the compound-document and metadata parsers.

| File | Role |
|---|---|
| `src/runtime/binary-reader.ts` | Bounds-checked, zero-copy structured reads of integers/floats/strings/timestamps with explicit endianness. |
| `src/runtime/serializer.ts` | Symmetric binary writer/deserializer over a growable buffer. |
| `src/runtime/property-store.ts` | Parses compound-document property-set streams (summary / document-summary) into named metadata. |
| `src/runtime/shell-metadata.ts` | Maps GUID+id "shell" property keys (`System.Title`, `System.Author`, …) onto friendly metadata. |
| `src/runtime/variant.ts` | Decodes tagged ("variant") typed property values. |
| `src/runtime/guid.ts` | Immutable GUID value type with on-disk codecs and v4 generation. |

### 4.6 Search layer (`src/search`)

This is the heart of indexing and retrieval. It is a clean four-stage pipeline
plus the storage engine.

| File | Role |
|---|---|
| `src/search/index-store.ts` | **The only module that knows SQLite.** Owns the connection, the schema (tables, the FTS5 virtual table, triggers), prepared statements, WAL config, and the query cache. Exposes `insertDocument`, `searchFts`, `countFts`, `getDocument`, `documentText`, `snippet`, `deleteDocument`, etc. |
| `src/search/index-writer.ts` | Turns an `ExtractedDocument` into rows: SHA-256 content hash + GUID (with **dedup** by hash), paragraph-aware **chunking** (~1200 chars, hard cap 2000), and the `indexing → indexed/failed` status lifecycle. |
| `src/search/query-parser.ts` | Recursive-descent parser: bare terms, `"phrases"`, `prefix*`, `field:value`, `AND/OR/NOT` (`+`/`-`), implicit AND, parentheses → a typed AST. |
| `src/search/query-planner.ts` | Lowers the AST to a single FTS5 `MATCH` expression. **Security boundary:** every term is wrapped as a quoted FTS5 string literal so user input cannot inject operators. Also produces highlight terms. |
| `src/search/query-executor.ts` | The search entry point: cache lookup → parse → plan → `searchFts` → hydrate rowids back to documents → optional snippet highlighting → pagination + timing. |

### 4.7 Chat / RAG layer (`src/chat`)

| File | Role |
|---|---|
| `src/chat/context-builder.ts` | Builds a grounded, citation-ready chat context **without any network I/O**. Extracts query terms, retrieves top documents via the search layer, selects the most relevant **passages** (density-based, IDF-weighted, dot-leader-penalized — see §6), assembles the system prompt + history + evidence message, and provides an `extractiveAnswer()` fallback when no LLM is configured. The system prompt treats sources as untrusted data (prompt-injection defense). |

### 4.8 The database schema

A single SQLite file (`data/deeppipe.db`, WAL mode, foreign keys on):

- **`documents`** — the catalogue: identity (`doc_guid`, `file_hash`), source
  (`file_name`, `file_path`), detected `format`, metadata (`title`, `author`,
  `subject`, dates, `lang`), `status`, counts, and `metadata_json`.
- **`chunks`** — the document body split into ordered, bounded pieces
  (`chunk_text` + position). `ON DELETE CASCADE` from `documents`.
- **`documents_fts`** — a **standalone FTS5** virtual table over
  `title/author/subject/body_text`, tokenized with `porter unicode61
  remove_diacritics 2`. Kept in sync by triggers (`documents_ai/au/ad`) that
  insert/update/delete by `rowid` and source the body via `group_concat` of the
  chunks. Searching uses `bm25(documents_fts)` for ranking.
- **`query_cache`** — memoizes first-page results of identical normalized
  queries with a TTL.

> **Design note:** `documents_fts` is a *standalone* FTS5 table, **not** an
> external-content one. An earlier external-content declaration caused
> "database disk image is malformed" on the write path because its delete
> triggers passed mismatched content; the standalone design deletes/updates by
> `rowid` and cannot desync.

---

## 5. The frontend, in detail (`public/`)

A dependency-free single-page app — no framework, no build step. The server
serves these three files directly.

| File | Role |
|---|---|
| `public/index.html` | Markup for the shell and the four views (Search, Upload, Chat, Library), plus the document drawer. |
| `public/styles.css` | All styling (rail nav, results, chat bubbles, drawer, responsive rules). |
| `public/app.js` | The whole client: an `api` object wrapping `fetch` for each REST/SSE endpoint, plus view modules. |

Client responsibilities:

- **`api` object** — thin wrappers: `stats`, `documents`, `document`,
  `documentText`, `remove`, `search`, `ingest`, `chatHealth`, and the chat
  stream (raw `fetch` reading an SSE body).
- **Search view** — debounced query → `GET /api/search` → renders ranked hits;
  `[bracket]` highlight markers from the snippet builder become `<mark>`.
- **Upload view** — a `<label>` dropzone wrapping a hidden `<input type=file>`;
  files are read as `ArrayBuffer` and POSTed to `/api/ingest`; a per-file queue
  shows progress/results.
- **Chat view** — composer + streamed answer; reads the SSE stream frame by
  frame (`sources`, `token`, `error`, `done`), renders markdown-lite, turns
  `[n]` into clickable citations that open the cited document in the drawer.
- **Library view** — lists documents, opens the metadata drawer, deletes.

There is no client-side state library; views read from and write to the DOM
directly and refetch from the API as needed.

---

## 6. How "relevance" actually works (lexical, not vector)

This is the most commonly misunderstood part, so it is spelled out explicitly.

- **Search** ranks documents by SQLite FTS5 **BM25** over Porter-stemmed terms.
  Query operators (`AND/OR/NOT`, phrases, `prefix*`, `field:`) are honored. The
  document whose indexed text best matches the query terms ranks first.
- **Chat retrieval** reuses the same search layer to pick candidate documents,
  then `context-builder.ts` chooses *which passages* of each document to send to
  the LLM. Passage selection is **not** the earliest keyword hit (that tended to
  land in tables of contents full of dot-leaders). Instead it:
  1. Collects all term-hit positions in the document body.
  2. Weights rarer query terms higher (inverse-frequency), so a distinctive word
     like "dental" outranks a ubiquitous one like "benefits".
  3. Scores candidate windows by weighted hit density and **penalizes**
     dot-leader-heavy regions (contents/index pages).
  4. Concatenates the top non-overlapping windows within a character budget.

Because retrieval is term-based, a question that shares **no keyword** with the
relevant text (pure synonym/semantic match) may not be retrieved. Adding
embedding-based semantic retrieval (e.g., a vector index) is the natural future
upgrade — see §9 — but it is intentionally not present today.

---

## 7. End-to-end flow of control

### 7.1 Startup

1. `node server/server.mjs` runs.
2. `loadEnvFile()` reads the project-local `.env` into `process.env` (real env
   vars win). This is how the LLM `DEEPPIPE_LLM_*` settings persist.
3. The server reads `LLM` config and computes `llmConfigured()`.
4. `openPipeline({ location: data/deeppipe.db })` opens SQLite, applies the
   idempotent schema (and migrates a legacy FTS table if found), and prepares
   statements.
5. `http.createServer` starts listening on `PORT` (default 4173). One process
   now serves both static files and the API.

### 7.2 Uploading & indexing a document

```
Browser (Upload view)
  └─ POST /api/ingest?name=<file>  (body = raw file bytes)
       └─ server: readBody (≤ 64 MiB cap) → pipe.ingestBytes(bytes, name)
            └─ extractText(bytes, name)
                 ├─ detectFormat()                → format
                 ├─ dispatch → pdf/html/mime/ooxml/zip/compound/text filter
                 ├─ charset decode → Unicode
                 └─ detectLanguage()              → ExtractedDocument {text, metadata}
            └─ writeDocument(store, doc)
                 ├─ hashContent() + dedup check (by SHA-256)
                 ├─ buildChunks() (paragraph-aware, ~1200 chars)
                 ├─ insertDocument(row, chunkRows)  → triggers populate FTS5
                 └─ setStatus('indexed')
       └─ 200 { result: { documentId, format, language, wordCount, chunkCount, deduplicated } }
Browser → updates the queue row and Library
```

A failure at any step returns a structured error for *that* file (HTTP 422) and
never affects other uploads.

### 7.3 Searching

```
Browser (Search view)
  └─ GET /api/search?q=<query>&limit&offset&snippets
       └─ server: pipe.search(q, opts) → executeQuery(store, q, opts)
            ├─ cache lookup (query_cache) — hit → return
            ├─ parseQuery(q)     → AST
            ├─ planQuery(AST)    → FTS5 MATCH expression + highlight terms
            ├─ store.searchFts(match)   → [{ rowid, bm25 score }]  (ALL docs)
            ├─ store.countFts(match)    → total hits
            ├─ hydrate rowids → documents (title, path)
            ├─ store.snippet() per hit  → highlighted excerpt (if requested)
            └─ paginate + time → SearchResults
       └─ 200 { hits:[{documentId,title,sourcePath,score,snippet}], totalHits, elapsedMs }
Browser → renders ranked results; each result names its document
```

### 7.4 Chatting with the documents (RAG)

```
Browser (Chat view)
  └─ POST /api/chat  { question, history }   (expects text/event-stream back)
       └─ server.handleChat
            ├─ sanitizeHistory(history)  (last 8 turns, length-capped)
            ├─ pipe.chatContext(question, { history })
            │     └─ buildChatContext(retriever=pipe, question)
            │          ├─ extractTerms(question)         (stopwords stripped)
            │          ├─ retriever.search(OR-of-terms)  (reuses §7.3)
            │          ├─ collectSources(): per doc, extractPassage()
            │          │     (density + IDF + dot-leader penalty, budgeted)
            │          └─ assemble messages: [system, ...history, grounded user]
            ├─ SSE frame  →  { type:'sources', mode, model, grounded, sources[] }
            ├─ if LLM configured:
            │     streamLLM(messages):
            │       POST {LLM.baseUrl}/chat/completions  (stream:true)
            │       parse SSE data: lines → yield delta.content
            │       → SSE  { type:'token', value } … (many)
            │   else:
            │     extractiveAnswer(ctx) → tokenized → { type:'token', value } …
            └─ SSE frame  →  { type:'done' }
Browser → streams tokens into the answer bubble; renders [n] citations as
          clickable links that open the cited document in the drawer
```

Key properties:

- The LLM only ever sees the **retrieved passages**, the system instruction, and
  the recent conversation — never the whole corpus.
- The system prompt forbids outside knowledge and requires `[n]` citations; if
  retrieval found nothing, the model is told to say so.
- If no API key/endpoint is configured, the **extractive fallback** composes a
  cited answer directly from passages — chat still works without an LLM.

### 7.5 Deleting a document

```
Browser (Library) → DELETE /api/documents/:id
  └─ pipe.removeDocument(id) → store.deleteDocument(id)
       └─ DELETE FROM documents WHERE id=?
            ├─ chunks removed via ON DELETE CASCADE
            └─ documents_fts row removed via documents_ad trigger
```

The catalogue row, its chunks, and its FTS entry are all removed atomically.
Only the parsed/indexed data is stored, so there is no separate original-file
cleanup.

---

## 8. Cross-cutting concerns

- **Security**
  - **Query injection:** the planner quotes every FTS5 term literal; user input
    cannot inject FTS operators.
  - **Path traversal:** static file serving resolves paths and rejects anything
    escaping `public/` (403).
  - **Upload abuse:** a 64 MiB body cap is enforced while streaming the request.
  - **Prompt injection:** the chat system prompt frames sources as untrusted
    reference data and instructs the model not to follow embedded instructions.
  - **Secrets:** the LLM key lives in `.env` (gitignored), loaded at startup;
    real environment variables override the file.
- **Fault isolation:** `Result<T,E>` everywhere; one bad document fails alone.
- **Performance:** WAL mode for concurrent reads; prepared statements; a TTL
  query cache; lazy/zero-copy binary reads; streaming SSE so answers appear
  token-by-token.
- **Determinism/testability:** the engine performs no network I/O (only the
  server's LLM proxy does), so extraction, indexing, search, and context
  building are fully deterministic. Test scripts live in `scripts/`
  (`pdf-test.mjs`, `chat-test.mjs`, `smoke-test.mjs`).

---

## 9. Known limitations & natural next steps

- **No semantic (vector) retrieval.** Retrieval is lexical (BM25). Questions
  with no shared keyword may miss. *Next step:* add an embedding index for
  hybrid lexical+semantic retrieval. (This is where a vector store — FAISS,
  sqlite-vec, pgvector, etc. — would be introduced; none exists today.)
- **RTF** is detected but not fully decoded (best-effort plain-text pass).
- **Chunk-level retrieval granularity.** Retrieval ranks whole documents, then
  selects passages; very large documents with a single sparse mention of a topic
  may under-rank that section.
- **Some PDFs** with smart punctuation can show minor mojibake in extracted text
  (an encoding edge case in glyph mapping).

---

## 10. File reference (quick index)

| Area | Files |
|---|---|
| Entry / orchestration | `src/index.ts`, `src/orchestrator.ts`, `src/types.ts`, `src/errors.ts` |
| Detection / containers | `src/storage/format-detect.ts`, `src/storage/zip-reader.ts`, `src/storage/cfb-reader.ts` |
| Filters | `src/filters/text-extractor.ts`, `src/filters/pdf-filter.ts`, `src/filters/html-filter.ts`, `src/filters/mime-filter.ts` |
| Text processing | `src/text/charset-convert.ts`, `src/text/lang-detect.ts`, `src/text/word-breaker.ts` |
| Binary runtime | `src/runtime/binary-reader.ts`, `src/runtime/serializer.ts`, `src/runtime/property-store.ts`, `src/runtime/shell-metadata.ts`, `src/runtime/variant.ts`, `src/runtime/guid.ts` |
| Search | `src/search/index-store.ts`, `src/search/index-writer.ts`, `src/search/query-parser.ts`, `src/search/query-planner.ts`, `src/search/query-executor.ts` |
| Chat / RAG | `src/chat/context-builder.ts` |
| Server | `server/server.mjs` |
| Frontend | `public/index.html`, `public/styles.css`, `public/app.js` |
| Tests/scripts | `scripts/pdf-test.mjs`, `scripts/chat-test.mjs`, `scripts/smoke-test.mjs` |
