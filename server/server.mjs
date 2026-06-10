// DeepPipe — Document Ingestion & AI Search Pipeline - Copyright © Jinan Kordab 2026
/**
 * DeepPipe HTTP server.
 *
 * A dependency-free Node server that exposes the DeepPipe engine over a small
 * REST API and serves the single-page web client. The index is persisted to
 * `data/deeppipe.db` so ingested documents survive restarts.
 *
 * Routes:
 *   GET    /                      → web client
 *   GET    /api/stats             → { documentCount }
 *   GET    /api/documents         → StoredDocument[]            (?limit&offset)
 *   GET    /api/documents/:id     → StoredDocument
 *   GET    /api/documents/:id/text→ { text }                    (reconstructed)
 *   DELETE /api/documents/:id     → { ok: true }
 *   POST   /api/ingest            → IngestResult                (?name=<file>)
 *   GET    /api/search            → SearchResults               (?q&limit&offset&snippets)
 *   GET    /api/chat/health       → { configured, provider, model }
 *   POST   /api/chat              → text/event-stream            (grounded RAG answer)
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname } from 'node:path';
import '../quiet-dotenv.mjs';
import { openPipeline, extractiveAnswer } from '@kordabjinan/deeppipe';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const PUBLIC_DIR = join(ROOT, 'public');
const DATA_DIR = join(ROOT, 'data');

/**
 * Loads `KEY=VALUE` pairs from a local `.env` file into `process.env`.
 *
 * Lets configuration (such as the chat model's API key) live with the project
 * so it survives restarts without depending on machine-wide environment
 * variables. Real environment variables always win, so an explicitly exported
 * value overrides the file. Lines that are blank or start with `#` are ignored,
 * and surrounding quotes on values are stripped.
 *
 * @param {string} path - Absolute path to the `.env` file.
 */
function loadEnvFile(path) {
  if (!existsSync(path)) return;
  let contents;
  try {
    contents = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (key.length === 0 || key in process.env) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadEnvFile(join(ROOT, '.env'));

const PORT = Number(process.env.PORT ?? 4173);
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024; // 64 MiB per file

/**
 * Language-model configuration for the chat feature, read from the environment.
 * Works with any OpenAI-compatible Chat Completions endpoint (OpenAI, Azure,
 * Ollama, LM Studio, vLLM, …). Local servers need no API key.
 */
const LLM = {
  baseUrl: (process.env.DEEPPIPE_LLM_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, ''),
  apiKey: process.env.DEEPPIPE_LLM_API_KEY ?? '',
  model: process.env.DEEPPIPE_LLM_MODEL ?? 'gpt-4o-mini',
};

/** True when a usable model endpoint is configured (cloud key or local URL). */
function llmConfigured() {
  const isDefaultCloud = LLM.baseUrl === 'https://api.openai.com/v1';
  return Boolean(LLM.apiKey) || !isDefaultCloud;
}

mkdirSync(DATA_DIR, { recursive: true });

const opened = openPipeline({ location: join(DATA_DIR, 'deeppipe.db') });
if (!opened.ok) {
  console.error('Failed to open index:', opened.error.message);
  process.exit(1);
}
const pipe = opened.value;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

/** Sends a JSON response. */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

/** Translates a DeepPipe error into a JSON error response. */
function sendError(res, status, error) {
  const payload = typeof error?.toJSON === 'function'
    ? error.toJSON()
    : { code: 'INTERNAL', message: String(error?.message ?? error) };
  sendJson(res, status, { error: payload });
}

/** Reads the full request body into a Buffer, enforcing a size cap. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_UPLOAD_BYTES) {
        reject(new Error('Upload exceeds maximum size'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Serves a static asset from the public directory. */
async function serveStatic(res, urlPath) {
  const safe = urlPath === '/' ? '/index.html' : urlPath;
  const filePath = join(PUBLIC_DIR, safe.replace(/^\/+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendError(res, 403, { code: 'FORBIDDEN', message: 'Forbidden' });
    return;
  }
  try {
    const data = await readFile(filePath);
    const type = MIME_TYPES[extname(filePath)] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': type });
    res.end(data);
  } catch {
    sendError(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const { pathname } = url;
  const method = req.method ?? 'GET';

  try {
    // ---- API ----------------------------------------------------------------
    if (pathname === '/api/stats' && method === 'GET') {
      return sendJson(res, 200, { documentCount: pipe.documentCount() });
    }

    if (pathname === '/api/documents' && method === 'GET') {
      const limit = clampInt(url.searchParams.get('limit'), 50, 1, 500);
      const offset = clampInt(url.searchParams.get('offset'), 0, 0, 1_000_000);
      return sendJson(res, 200, { documents: pipe.listDocuments(limit, offset) });
    }

    const docMatch = pathname.match(/^\/api\/documents\/(\d+)(\/text)?$/);
    if (docMatch) {
      const id = Number(docMatch[1]);
      if (method === 'GET' && docMatch[2] === '/text') {
        const text = pipe.documentText(id);
        if (text === undefined) return sendError(res, 404, { code: 'NOT_FOUND', message: 'No such document' });
        return sendJson(res, 200, { text });
      }
      if (method === 'GET') {
        const doc = pipe.getDocument(id);
        if (!doc) return sendError(res, 404, { code: 'NOT_FOUND', message: 'No such document' });
        return sendJson(res, 200, { document: doc });
      }
      if (method === 'DELETE') {
        const removed = pipe.removeDocument(id);
        if (!removed.ok) return sendError(res, 500, removed.error);
        return sendJson(res, 200, { ok: true });
      }
    }

    if (pathname === '/api/ingest' && method === 'POST') {
      const name = url.searchParams.get('name') ?? '';
      const body = await readBody(req);
      if (body.length === 0) return sendError(res, 400, { code: 'EMPTY', message: 'Empty upload' });
      const result = pipe.ingestBytes(body, name);
      if (!result.ok) return sendError(res, 422, result.error);
      return sendJson(res, 200, { result: result.value });
    }

    if (pathname === '/api/search' && method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      if (q.trim().length === 0) {
        return sendJson(res, 200, { hits: [], totalHits: 0, elapsedMs: 0 });
      }
      const limit = clampInt(url.searchParams.get('limit'), 20, 1, 200);
      const offset = clampInt(url.searchParams.get('offset'), 0, 0, 1_000_000);
      const snippets = url.searchParams.get('snippets') !== 'false';
      const results = pipe.search(q, { limit, offset, snippets });
      if (!results.ok) return sendError(res, 400, results.error);
      return sendJson(res, 200, results.value);
    }

    if (pathname === '/api/chat/health' && method === 'GET') {
      return sendJson(res, 200, {
        configured: llmConfigured(),
        provider: llmConfigured() ? 'llm' : 'extractive',
        model: llmConfigured() ? LLM.model : null,
      });
    }

    if (pathname === '/api/chat' && method === 'POST') {
      return handleChat(req, res);
    }

    if (pathname.startsWith('/api/')) {
      return sendError(res, 404, { code: 'NOT_FOUND', message: 'Unknown endpoint' });
    }

    // ---- Static -------------------------------------------------------------
    if (method === 'GET') {
      return serveStatic(res, pathname);
    }

    sendError(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' });
  } catch (error) {
    sendError(res, 500, error);
  }
});

/** Parses an integer query param, clamping into [min, max] with a fallback. */
function clampInt(raw, fallback, min, max) {
  const n = Number.parseInt(raw ?? '', 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/** Writes a single Server-Sent Events data frame as a JSON payload. */
function sse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

/** Sanitizes client-supplied conversation history into safe model turns. */
function sanitizeHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const turns = [];
  for (const item of raw.slice(-8)) {
    const role = item?.role === 'assistant' ? 'assistant' : 'user';
    const content = String(item?.content ?? '').slice(0, 4000);
    if (content.trim().length > 0) turns.push({ role, content });
  }
  return turns;
}

/**
 * Handles a grounded chat request: retrieve evidence, stream an answer.
 *
 * Emits a `sources` frame first, then `token` frames as the answer is produced
 * (by the configured language model, or by the built-in extractive fallback),
 * and finally a `done` frame.
 */
async function handleChat(req, res) {
  let payload;
  try {
    const body = await readBody(req);
    payload = JSON.parse(body.toString('utf8') || '{}');
  } catch {
    return sendError(res, 400, { code: 'BAD_JSON', message: 'Invalid JSON body' });
  }

  const question = String(payload.question ?? '').trim();
  if (question.length === 0) {
    return sendError(res, 400, { code: 'EMPTY', message: 'Missing question' });
  }
  const history = sanitizeHistory(payload.history);

  const built = pipe.chatContext(question, { history });
  if (!built.ok) return sendError(res, 400, built.error);
  const ctx = built.value;

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });

  const configured = llmConfigured();
  sse(res, {
    type: 'sources',
    mode: configured ? 'llm' : 'extractive',
    model: configured ? LLM.model : null,
    grounded: ctx.grounded,
    sources: ctx.sources.map((s) => ({
      index: s.index,
      documentId: s.documentId,
      title: s.title,
      sourcePath: s.sourcePath,
      score: s.score,
    })),
  });

  try {
    if (configured) {
      for await (const token of streamLLM(ctx.messages)) {
        sse(res, { type: 'token', value: token });
      }
    } else {
      const answer = extractiveAnswer(ctx);
      for (const piece of answer.match(/\S+\s*|\s+/g) ?? [answer]) {
        sse(res, { type: 'token', value: piece });
      }
    }
  } catch (error) {
    sse(res, { type: 'error', message: String(error?.message ?? error) });
  }

  sse(res, { type: 'done' });
  res.end();
}

/**
 * Streams an assistant reply token-by-token from an OpenAI-compatible
 * Chat Completions endpoint.
 *
 * @param messages - The grounded message sequence to send.
 * @yields Text fragments as they arrive.
 */
async function* streamLLM(messages) {
  const response = await fetch(`${LLM.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(LLM.apiKey ? { authorization: `Bearer ${LLM.apiKey}` } : {}),
    },
    body: JSON.stringify({ model: LLM.model, messages, stream: true, temperature: 0.2 }),
  });

  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Model request failed (HTTP ${response.status}). ${detail.slice(0, 240)}`);
  }

  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try {
        const json = JSON.parse(data);
        const token = json.choices?.[0]?.delta?.content;
        if (token) yield token;
      } catch {
        // Ignore keep-alive comments and partial frames.
      }
    }
  }
}

server.listen(PORT, () => {
  console.log(`\n  DeepPipe console running at  http://localhost:${PORT}\n`);
  console.log(`  Index: ${join(DATA_DIR, 'deeppipe.db')}`);
  console.log(`  Documents indexed: ${pipe.documentCount()}`);
  console.log(`  Chat: ${llmConfigured() ? `${LLM.model} via ${LLM.baseUrl}` : 'extractive fallback (no LLM configured)'}\n`);
});

function shutdown() {
  server.close(() => {
    pipe.close();
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
