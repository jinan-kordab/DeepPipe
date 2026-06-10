// DeepPipe — Document Ingestion & AI Search Pipeline - Copyright © Jinan Kordab 2026
import assert from 'node:assert';
import '../quiet-dotenv.mjs';
import { openPipeline, buildChatContext, extractiveAnswer } from '@kordabjinan/deeppipe';

const pipe = openPipeline({ location: ':memory:' }).value;

const dental = [
  '<!DOCTYPE html><html><head><title>Benefits Booklet</title>',
  '<meta name="author" content="HR Department"></head><body>',
  '<p>The dental plan covers preventive care at 100%. The annual deductible ',
  'is $50 per person. Orthodontia is covered at 50% up to a $1500 lifetime maximum.</p>',
  '</body></html>',
].join('');
const vision = [
  '<!DOCTYPE html><html><head><title>Vision Plan</title></head><body>',
  '<p>The vision plan provides one eye exam per year and an allowance of $150 ',
  'toward frames or contact lenses.</p></body></html>',
].join('');

assert.ok(pipe.ingestBytes(Buffer.from(dental), 'benefits.html').ok, 'ingest dental');
assert.ok(pipe.ingestBytes(Buffer.from(vision), 'vision.html').ok, 'ingest vision');

// 1. A grounded question retrieves the right source and builds a model prompt.
{
  const built = pipe.chatContext('What is the dental deductible?');
  assert.ok(built.ok, 'chatContext ok');
  const ctx = built.value;
  assert.ok(ctx.grounded, 'grounded');
  assert.ok(ctx.sources.length >= 1, 'has sources');
  assert.equal(ctx.messages[0].role, 'system', 'system prompt first');
  const userMsg = ctx.messages[ctx.messages.length - 1].content;
  assert.ok(/Sources:/.test(userMsg), 'embeds sources');
  assert.ok(/deductible/i.test(userMsg), 'passage contains the topic');
  const top = ctx.sources[0];
  assert.ok(/benefits/i.test(top.sourcePath) || /Benefits/.test(top.title), 'dental source ranks first');
  console.log('  grounded sources:', ctx.sources.map((s) => `[${s.index}] ${s.title}`).join(', '));

  const answer = extractiveAnswer(ctx);
  console.log('  extractive answer:', JSON.stringify(answer));
  assert.ok(/\[\d+\]/.test(answer), 'extractive answer cites a source');
  assert.ok(/50/.test(answer) || /deductible/i.test(answer), 'answer references the figure');
}

// 2. History is replayed between the system prompt and the grounded turn.
{
  const built = pipe.chatContext('And what about orthodontia?', {
    history: [
      { role: 'user', content: 'What is the dental deductible?' },
      { role: 'assistant', content: 'The dental deductible is $50 per person [1].' },
    ],
  });
  assert.ok(built.ok && built.value.messages.length === 4, 'history replayed (system+2+user)');
  assert.equal(built.value.messages[1].role, 'user', 'history user turn');
  assert.equal(built.value.messages[2].role, 'assistant', 'history assistant turn');
}

// 3. An unanswerable question degrades gracefully (no evidence).
{
  const built = pipe.chatContext('What is the airspeed velocity of an unladen swallow?');
  assert.ok(built.ok, 'ok even with no matches');
  const ctx = built.value;
  assert.equal(ctx.grounded, false, 'not grounded');
  assert.equal(ctx.sources.length, 0, 'no sources');
  const answer = extractiveAnswer(ctx);
  console.log('  no-evidence answer:', JSON.stringify(answer));
  assert.ok(/couldn't find|could not find/i.test(answer), 'admits no evidence');
}

// 4. Empty question is handled without throwing.
{
  const built = pipe.chatContext('   ');
  assert.ok(built.ok && built.value.grounded === false, 'empty question safe');
}

pipe.close();
console.log('\nCHAT CONTEXT TEST PASSED');
