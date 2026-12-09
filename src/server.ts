import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { config } from './config.js';
import { Memory } from './memory.js';
import { Agent } from './agent.js';
import { formatTime, type Clock } from './time.js';

const memory = new Memory(config.dbPath);
const agent = new Agent(memory);
const page = new URL('../public/index.html', import.meta.url);

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) throw new Error('body too large');
  }
  return raw ? JSON.parse(raw) : {};
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function clockFrom(b: Record<string, unknown>): Clock {
  const timeZone = typeof b.timeZone === 'string' && b.timeZone ? b.timeZone : 'UTC';
  const offsetMinutes = Number.isFinite(b.offsetMinutes) ? Number(b.offsetMinutes) : 0;
  return { now: new Date(), timeZone, offsetMinutes };
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(await readFile(page));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/history') {
      const tz = url.searchParams.get('tz') || 'UTC';
      json(
        res,
        200,
        memory.all().map((t) => ({ ...t, when: formatTime(t.createdAt, tz) })),
      );
      return;
    }

    if (req.method === 'DELETE' && url.pathname === '/api/history') {
      memory.clear();
      json(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const b = await body(req);
      const text = typeof b.text === 'string' ? b.text.trim() : '';
      if (!text) return json(res, 400, { error: 'text is required' });

      // Server-sent events: the UI renders tokens and search steps as they happen.
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      for await (const ev of agent.run(text, clockFrom(b))) {
        res.write(`data: ${JSON.stringify(ev)}\n\n`);
      }
      res.end();
      return;
    }

    json(res, 404, { error: 'not found' });
  } catch (err) {
    if (!res.headersSent) json(res, 500, { error: String(err) });
    else res.end();
  }
});

server.listen(config.port, () => {
  console.log(`Chat agent on http://localhost:${config.port}  (model: ${config.model}, search: ${config.tavilyKey ? 'Tavily' : 'Google via Gemini'})`);
  if (!config.geminiKey) console.warn('GEMINI_API_KEY is not set: copy .env.example to .env and add a key.');
  if (!config.tavilyKey) console.warn('TAVILY_API_KEY is not set: search falls back to Gemini grounding, which free keys often cannot use.');
});
