/**
 * Gives the agent some past to remember, so memory questions can be tried at once.
 * Each question is run through the real agent with the clock set back in time,
 * so the stored answers are real answers (searched today, dated in the past).
 *
 *   npm run seed            add the demo history
 *   npm run seed -- --reset clear memory first
 */
import { config } from '../src/config.js';
import { Memory } from '../src/memory.js';
import { Agent } from '../src/agent.js';
import { formatTime, type Clock } from '../src/time.js';

const DAY = 86_400_000;
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const offsetMinutes = -new Date().getTimezoneOffset();

const past: { daysAgo: number; hour: number; question: string }[] = [
  { daysAgo: 36, hour: 10, question: 'Compare managed Postgres hosting for a small SaaS: Neon, Supabase and Railway. Cheapest paid plan for each?' },
  { daysAgo: 36, hour: 11, question: 'What is the current Node.js LTS version?' },
  { daysAgo: 8, hour: 15, question: 'Shortlist 5 CRM tools for a 20-person sales team, with per-seat pricing.' },
  { daysAgo: 2, hour: 9, question: 'What are the main differences between pgvector and a dedicated vector database?' },
];

const memory = new Memory(config.dbPath);
if (process.argv.includes('--reset')) memory.clear();
const agent = new Agent(memory);

const done = new Set(memory.all().map((t) => t.question));
for (const p of past) {
  if (done.has(p.question)) continue; // re-running the seed does not duplicate turns
  const d = new Date(Date.now() - p.daysAgo * DAY);
  d.setHours(p.hour, 0, 0, 0);
  const clock: Clock = { now: d, timeZone, offsetMinutes };
  process.stdout.write(`${formatTime(d.getTime(), timeZone)}  ${p.question}\n`);
  for await (const ev of agent.run(p.question, clock)) {
    if (ev.type === 'search') process.stdout.write(`   searched: ${ev.queries.join(' | ')}\n`);
    if (ev.type === 'error') {
      console.error(`   failed: ${ev.message}`);
      process.exit(1);
    }
    if (ev.type === 'done') process.stdout.write(`   saved as #${ev.turnId} (${ev.ms} ms)\n`);
  }
}
