# DeepPipe — Getting Started

DeepPipe is a document indexing, full-text search, and AI chat app. The backend
serves both the REST API and the web frontend from a single Node process.

## Prerequisites

- Node.js >= 18 (tested on v22)
- Run all commands from the project root (the folder containing `package.json`)
- First time only: install dependencies with `npm install`

## Quick start (everything in one go)

From a terminal, change into the project root and run:

```powershell
# 1. Go to the project root (the folder containing package.json)
cd DeepPipe

# 2. Install dependencies (first time only)
npm install

# 3. Build the TypeScript and start the server
npm run serve
```

Then open http://localhost:4173 in your browser. That's it — the same process
serves both the API and the web app.

## 1. Start the backend

```powershell
# From the project root

# Build the TypeScript, then start the server (use this after code changes):
npm run serve

# Or, if the build is already up to date, start it directly:
npm run start
```

When it's running you'll see:

```
DeepPipe console running at  http://localhost:4173
Index: ...\data\deeppipe.db
Chat: deepseek-chat via https://api.deepseek.com/v1
```

The index is persisted to `data/deeppipe.db`, so uploaded documents survive
restarts. Stop the server with `Ctrl+C`.

### Chat (AI) configuration

The chat model is configured in the `.env` file at the project root and loads
automatically on startup:

```
DEEPPIPE_LLM_BASE_URL=https://api.deepseek.com/v1
DEEPPIPE_LLM_API_KEY=<your-key>
DEEPPIPE_LLM_MODEL=deepseek-chat
```

Any OpenAI-compatible endpoint works (OpenAI, DeepSeek, Ollama, LM Studio, …).
Without a key, chat falls back to a non-AI extractive answer. See
`.env.example` for a template.

## 2. Start the frontend

The frontend is served by the backend — there is **no separate frontend
server**. Once the backend is running, open:

```
http://localhost:4173
```

## 3. Using the app

1. **Upload** — Click the Upload button and choose a document (PDF, text, etc.).
   It is parsed, indexed, and added to your Library.
2. **Search** — Type a query in the Search view to get full-text results with
   highlighted snippets. Click a result to open the document.
3. **Chat** — Open the Chat view and ask a question about your documents. The
   answer is grounded in your indexed content and shows numbered source
   citations — click `[1]`, `[2]`, … to jump to the source passage.
4. **Library** — Browse, open, or delete previously uploaded documents.

## Supported file types

Detection is primarily by magic bytes (file signature), with the file extension
as a fallback. Max upload size is 64 MiB per file.

### Fully supported (text extracted)

| Type | Extensions | How it's parsed |
|------|-----------|-----------------|
| **PDF** | `.pdf` | Full PDF text extractor (incl. FlateDecode/LZW/ASCII85/ASCIIHex, encrypted RC4/AES) |
| **Office Open XML** | `.docx`, `.xlsx`, `.pptx` | OOXML (ZIP) parser — Word / Excel / PowerPoint |
| **Legacy MS Office** | `.doc`, `.xls`, `.ppt`, `.msg` | Compound-document (OLE/CFB) parser |
| **HTML** | `.html`, `.htm` | HTML filter (strips tags, reads metadata) |
| **MIME / email** | `.eml`, `.mht`, `.mhtml` | MIME filter (base64 / quoted-printable decoding) |
| **ZIP archives** | `.zip` | Archive parser (extracts text from contained entries) |
| **Plain text** | `.txt`, `.md`, `.csv`, `.log` | Plain-text extractor with encoding detection |

### Recognized but limited

| Type | Extensions | Notes |
|------|-----------|-------|
| **RTF** | `.rtf` | Detected, but not yet fully decoded — falls back to a best-effort plain-text pass, so formatting/control words may leak in |

Unknown or unrecognized files are not rejected — they fall through to the
plain-text extractor as a best-effort pass.

## Troubleshooting

- **Port already in use** — Another server instance is running. Stop it, or set
  a different port: `$env:PORT=4180; npm run start`.
- **Chat shows "extractive fallback"** — No API key is configured. Add one to
  `.env` and restart the backend.
- **Code changes not reflected** — Rebuild with `npm run serve` (plain
  `npm run start` does not rebuild).
