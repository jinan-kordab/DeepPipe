// DeepPipe — Document Ingestion & AI Search Pipeline - Copyright © Jinan Kordab 2026
/**
 * End-to-end smoke test (not part of the library build).
 *
 * Opens an in-memory index, ingests a handful of documents in several formats,
 * then runs queries and prints the results. Exits non-zero on any failure so it
 * can double as a CI gate.
 */

import { strict as assert } from 'node:assert';
import '../quiet-dotenv.mjs';
import { openPipeline } from '@kordabjinan/deeppipe';

function section(name) {
  process.stdout.write(`\n=== ${name} ===\n`);
}

function ok(message) {
  process.stdout.write(`  ok  ${message}\n`);
}

const opened = openPipeline({ location: ':memory:' });
assert.ok(opened.ok, 'pipeline should open');
const pipe = opened.value;

section('Ingest');

// 1. Plain text.
const plain = Buffer.from(
  'The quick brown fox jumps over the lazy dog. ' +
    'Indexing engines tokenize text and build inverted indexes for fast retrieval.',
  'utf8',
);
const r1 = pipe.ingestBytes(plain, 'fox.txt');
assert.ok(r1.ok, `plain text ingest failed: ${r1.ok ? '' : r1.error.message}`);
ok(`text  -> doc #${r1.value.documentId} format=${r1.value.format} words=${r1.value.wordCount} lang=${r1.value.language ?? '?'}`);

// 2. HTML with metadata.
const html = Buffer.from(
  '<!DOCTYPE html><html><head><title>Search Internals</title>' +
    '<meta name="author" content="Ada Lovelace">' +
    '<meta name="keywords" content="search, ranking, bm25"></head>' +
    '<body><h1>Ranking</h1><p>BM25 scores documents by term frequency and ' +
    'inverse document frequency. Relevance ranking is central to search.</p>' +
    '<script>ignore me</script></body></html>',
  'utf8',
);
const r2 = pipe.ingestBytes(html, 'ranking.html');
assert.ok(r2.ok, `html ingest failed: ${r2.ok ? '' : r2.error.message}`);
ok(`html  -> doc #${r2.value.documentId} format=${r2.value.format} words=${r2.value.wordCount}`);

// 3. MIME email.
const mime = Buffer.from(
  'From: bob@example.com\r\n' +
    'To: alice@example.com\r\n' +
    'Subject: Meeting notes about indexing\r\n' +
    'Content-Type: text/plain; charset=utf-8\r\n\r\n' +
    'We discussed the inverted index design and snippet generation today.',
  'utf8',
);
const r3 = pipe.ingestBytes(mime, 'notes.eml');
assert.ok(r3.ok, `mime ingest failed: ${r3.ok ? '' : r3.error.message}`);
ok(`mime  -> doc #${r3.value.documentId} format=${r3.value.format} words=${r3.value.wordCount}`);

assert.equal(pipe.documentCount(), 3, 'should have indexed 3 documents');
ok(`documentCount = ${pipe.documentCount()}`);

section('Dedup');
const dup = pipe.ingestBytes(plain, 'fox-copy.txt');
assert.ok(dup.ok, 'dedup ingest should succeed');
assert.equal(dup.value.deduplicated, true, 'identical content should deduplicate');
assert.equal(pipe.documentCount(), 3, 'dedup must not add a new document');
ok(`re-ingest of identical bytes deduplicated (count still ${pipe.documentCount()})`);

section('Search');

function search(query, opts) {
  const res = pipe.search(query, opts);
  assert.ok(res.ok, `query "${query}" failed: ${res.ok ? '' : res.error.message}`);
  const hits = res.value.hits;
  process.stdout.write(
    `  "${query}" -> ${res.value.totalHits} hit(s) in ${res.value.elapsedMs.toFixed(2)}ms\n`,
  );
  for (const h of hits) {
    process.stdout.write(
      `      #${h.documentId} score=${h.score.toFixed(3)} ${h.title ?? h.sourcePath}` +
        (h.snippet ? `  | ${h.snippet}` : '') +
        '\n',
    );
  }
  return hits;
}

const indexHits = search('index', { snippets: true });
assert.ok(indexHits.length >= 2, 'expected "index" to match multiple documents');

const bm25Hits = search('bm25 ranking');
assert.ok(
  bm25Hits.some((h) => h.documentId === r2.value.documentId),
  'BM25 query should surface the HTML ranking document',
);

const phraseHits = search('"inverted index"');
assert.ok(phraseHits.length >= 2, 'phrase query should match the text and mime docs');

const fieldHits = search('author:ada');
assert.ok(
  fieldHits.some((h) => h.documentId === r2.value.documentId),
  'field-scoped author query should find the HTML doc',
);

const boolHits = search('search AND ranking');
assert.ok(boolHits.length >= 1, 'boolean AND should return at least one hit');

const noHits = search('zzzznonexistentterm');
assert.equal(noHits.length, 0, 'nonsense query should return no hits');

section('Cache');
const first = pipe.search('index', { snippets: true });
const second = pipe.search('index', { snippets: true });
assert.ok(first.ok && second.ok, 'cached query should succeed');
assert.equal(second.value.totalHits, first.value.totalHits, 'cached totals should match');
ok('repeated query served consistently (cache path exercised)');

section('Remove');
const removed = pipe.removeDocument(r3.value.documentId);
assert.ok(removed.ok, 'remove should succeed');
assert.equal(pipe.documentCount(), 2, 'count should drop after removal');
ok(`removed doc #${r3.value.documentId}, documentCount = ${pipe.documentCount()}`);

pipe.close();

process.stdout.write('\nSMOKE TEST PASSED\n');
