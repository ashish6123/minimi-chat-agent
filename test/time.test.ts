import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveTimeRefs, type Clock } from '../src/time.js';

// Wednesday 9 Dec 2026, 18:00 in India (UTC+5:30)
const clock: Clock = {
  now: new Date('2026-12-09T12:30:00Z'),
  timeZone: 'Asia/Kolkata',
  offsetMinutes: 330,
};

const day = (iso: string) => new Date(`${iso}T00:00:00+05:30`).getTime();

test('"on 3 November" is that whole local day', () => {
  const [w] = resolveTimeRefs('What did I ask you on 3 November?', clock);
  assert.equal(w.start, day('2026-11-03'));
  assert.equal(w.end, day('2026-11-04'));
});

test('a bare weekday means the most recent one, never the future', () => {
  const [w] = resolveTimeRefs('On Monday we shortlisted 5 CRM tools', clock);
  assert.equal(w.start, day('2026-12-07'));
});

test('"last Tuesday" lands on a past Tuesday', () => {
  const [w] = resolveTimeRefs('Last Tuesday I asked you about Postgres hosting', clock);
  assert.ok(w.start < clock.now.getTime());
  assert.equal(new Date(w.start + 330 * 60_000).getUTCDay(), 2);
});

test('a date later this year without a year means last year', () => {
  const [w] = resolveTimeRefs('what did we discuss on 20 December?', clock);
  assert.equal(w.start, day('2025-12-20'));
});

test('"today" is the present, not a memory reference', () => {
  const ws = resolveTimeRefs('Is your answer still correct today?', clock);
  assert.equal(ws.length, 0);
});

test('a month name covers the whole month', () => {
  const [w] = resolveTimeRefs('what did I ask in November?', clock);
  assert.equal(w.start, day('2026-11-01'));
  assert.equal(w.end, day('2026-12-01'));
});
