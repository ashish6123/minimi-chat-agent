import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Memory, keywords } from '../src/memory.js';
import { resolveTimeRefs, type Clock } from '../src/time.js';

const clock: Clock = { now: new Date('2026-12-09T12:30:00Z'), timeZone: 'Asia/Kolkata', offsetMinutes: 330 };
const at = (iso: string) => new Date(iso).getTime();

function seeded() {
  const m = new Memory(':memory:');
  const base = { answer: '', sources: [], searches: [] };
  m.add({ ...base, createdAt: at('2026-11-03T10:00:00+05:30'), question: 'Best managed Postgres hosting under $50/month?' });
  m.add({ ...base, createdAt: at('2026-11-03T11:00:00+05:30'), question: 'Who won the cricket match yesterday?' });
  m.add({ ...base, createdAt: at('2026-12-07T09:00:00+05:30'), question: 'Shortlist 5 CRM tools for a 20-person sales team' });
  m.add({ ...base, createdAt: at('2026-12-08T09:00:00+05:30'), question: 'Explain vector databases' });
  return m;
}

test('keywords drop date and filler words', () => {
  assert.deepEqual(keywords('Last Tuesday I asked you about Postgres hosting. Has any pricing changed since?'), [
    'postgres',
    'hosting',
    'pricing',
  ]);
});

test('a dated question recalls that day only', () => {
  const m = seeded();
  const text = 'What did I ask you on 3 November?';
  const got = m.recall(text, resolveTimeRefs(text, clock), clock.now.getTime(), new Set());
  assert.deepEqual(
    got.map((t) => t.question),
    ['Best managed Postgres hosting under $50/month?', 'Who won the cricket match yesterday?'],
  );
});

test('a topic with the wrong date still finds the topic', () => {
  const m = seeded();
  const text = 'Last Tuesday I asked you about Postgres hosting. Has any pricing changed since then?';
  const got = m.recall(text, resolveTimeRefs(text, clock), clock.now.getTime(), new Set());
  assert.ok(got.some((t) => t.question.includes('Postgres')));
});

test('"on Monday" finds the CRM shortlist', () => {
  const m = seeded();
  const text = 'On Monday we shortlisted 5 CRM tools. Has any of them changed pricing since?';
  const got = m.recall(text, resolveTimeRefs(text, clock), clock.now.getTime(), new Set());
  assert.equal(got[0].question, 'Shortlist 5 CRM tools for a 20-person sales team');
});
