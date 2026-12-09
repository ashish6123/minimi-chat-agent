import { GoogleGenAI, Type, FunctionCallingConfigMode, type Content, type GenerateContentParameters, type Part } from '@google/genai';
import { config } from './config.js';
import { Memory, type Source, type Turn } from './memory.js';
import { searchAll, type Recency, type SearchResult } from './search.js';
import { formatTime, resolveTimeRefs, type Clock, type TimeWindow } from './time.js';

export type AgentEvent =
  | { type: 'recall'; windows: string[]; turns: { id: number; when: string; question: string }[] }
  | { type: 'search'; queries: string[] }
  | { type: 'delta'; text: string }
  | { type: 'sources'; sources: Source[] }
  | { type: 'done'; turnId: number; ms: number; when: string; model?: string }
  | { type: 'error'; message: string };

const MAX_ROUNDS = 3; // at most two rounds of searching, then the model must answer
const ANSWER_CHARS_IN_PROMPT = 1500;

const searchTool = {
  functionDeclarations: [
    {
      name: 'web_search',
      description:
        'Search the web. Put ALL the queries this answer needs (1-5, one per topic) in ONE call; they run in parallel. ' +
        'Use for anything time-sensitive or that may have changed: prices, releases, news, versions, current roles.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          queries: { type: Type.ARRAY, items: { type: Type.STRING }, description: '1 to 5 search queries, one per topic or product' },
          recency: {
            type: Type.STRING,
            enum: ['any', 'day', 'week', 'month', 'year'],
            description: 'Only results from this period. Use it for "since Monday", "this week", "latest".',
          },
        },
        required: ['queries'],
      },
    },
  ],
};

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + ' …' : s);

function describeTurn(t: Turn, tz: string): string {
  const lines = [`#${t.id} · ${formatTime(t.createdAt, tz)}`, `User asked: ${t.question}`, `You answered: ${clip(t.answer, ANSWER_CHARS_IN_PROMPT)}`];
  if (t.sources.length) lines.push(`Sources then: ${t.sources.map((s) => s.url).slice(0, 6).join(' , ')}`);
  return lines.join('\n');
}

function systemPrompt(clock: Clock, index: Turn[], recalled: Turn[], windows: TimeWindow[]): string {
  const memoryIndex = index.length
    ? index.map((t) => `#${t.id} · ${formatTime(t.createdAt, clock.timeZone)} · ${clip(t.question, 140)}`).join('\n')
    : '(no earlier conversations)';
  const dates = windows.length
    ? windows.map((w) => `"${w.text}" = ${w.label}`).join('; ')
    : 'none';
  const full = recalled.length ? recalled.map((t) => describeTurn(t, clock.timeZone)).join('\n\n') : '(none matched)';

  return `You are a fast, accurate chat assistant. You have one tool: web_search. You also remember every earlier conversation with this user, with the date and time of each message.

Current date and time: ${formatTime(clock.now.getTime(), clock.timeZone)} (${clock.timeZone}).

How to work:
- Search whenever the answer could have changed since your training data or depends on today: prices, plans, releases, news, versions, who holds a role, anything "latest". Do not search for stable facts, maths, writing help or small talk.
- Search once: put every query you need (up to 5, one per topic or product, with the current year) in a single web_search call. Only search a second time if the first results were missing something essential. Set recency when the user asks what changed since a date.
- Cite web facts inline as [n] with the result numbers you were given. Never invent numbers, prices, dates or URLs. If the results do not settle it, say what you could not confirm.
- Lead with the answer. Keep it short; use bullets or a small table for comparisons. Answer in the user's language.

Memory rules:
- When the user refers to an earlier conversation ("on Monday", "on 3 November", "last time", "what did I ask"), use the MEMORY below. Say when it was and what they asked, and summarise what you answered.
- If they ask whether an old answer is still correct, or what changed since: search now, then compare with the old answer item by item: what changed (with dates when the sources give them), what is the same, what you could not verify. If the old answer was wrong, say so plainly.
- If they describe something from the past that is not in memory (for example "we shortlisted 5 CRM tools" but no such turn exists), say you have no record of it, ask them to list the items or work from the names they give, and still help.
- Never make up a past conversation. If the date has no conversations, say so and name the nearest dates that do.

Dates mentioned in this message, resolved in the user's timezone: ${dates}

MEMORY: every earlier question, oldest first
${memoryIndex}

MEMORY: earlier turns relevant to this message, in full
${full}`;
}

function formatResults(results: { query: string; items: SearchResult[] }[], sources: Source[]) {
  return results.map(({ query, items }) => ({
    query,
    results: items.map((r) => {
      let src = sources.find((s) => s.url === r.url);
      if (!src) {
        src = { n: sources.length + 1, title: r.title, url: r.url, published: r.published };
        sources.push(src);
      }
      return { n: src.n, title: r.title, url: r.url, published: r.published, snippet: r.snippet };
    }),
  }));
}

export class Agent {
  private ai: GoogleGenAI;

  constructor(private memory: Memory) {
    // No hidden SDK retries: a quota error should switch models now, not stall the user for a minute.
    this.ai = new GoogleGenAI({ apiKey: config.geminiKey, httpOptions: { retryOptions: { attempts: 1 } } });
  }

  private cooldown = new Map<string, number>();

  /**
   * Opens a streamed model call, falling back to the next model when one is
   * rate-limited or overloaded. A model that failed is skipped for a minute.
   */
  private async openStream(req: Omit<GenerateContentParameters, 'model'>, preferred?: string) {
    const models = [...new Set([preferred, config.model, ...config.fallbackModels].filter(Boolean) as string[])];
    const ready = models.filter((m) => (this.cooldown.get(m) ?? 0) < Date.now());
    let lastErr: unknown = new Error('RESOURCE_EXHAUSTED: every model is cooling down after quota errors');
    for (const model of ready.length ? ready : models) {
      try {
        return { model, stream: await this.ai.models.generateContentStream({ ...req, model }) };
      } catch (err) {
        lastErr = err;
        if (!/429|RESOURCE_EXHAUSTED|quota|503|UNAVAILABLE|overloaded|high demand/i.test(String((err as Error).message))) throw err;
        this.cooldown.set(model, Date.now() + 60_000);
      }
    }
    throw lastErr;
  }

  async *run(question: string, clock: Clock): AsyncGenerator<AgentEvent> {
    const started = Date.now();
    const nowMs = clock.now.getTime();

    // 1. Memory, decided in code before the model runs: no extra LLM round trip.
    const windows = resolveTimeRefs(question, clock);
    const history = this.memory.recent(nowMs);
    const recalled = this.memory.recall(question, windows, nowMs, new Set(history.map((t) => t.id)));
    const index = this.memory.index(nowMs);
    if (windows.length || recalled.length) {
      yield {
        type: 'recall',
        windows: windows.map((w) => w.label),
        turns: recalled.map((t) => ({ id: t.id, when: formatTime(t.createdAt, clock.timeZone), question: t.question })),
      };
    }

    // 2. The live conversation goes in as real chat turns, stamped with their time.
    const contents: Content[] = [];
    for (const t of history) {
      contents.push({ role: 'user', parts: [{ text: `[${formatTime(t.createdAt, clock.timeZone)}] ${t.question}` }] });
      contents.push({ role: 'model', parts: [{ text: clip(t.answer, 3000) }] });
    }
    contents.push({ role: 'user', parts: [{ text: `[${formatTime(nowMs, clock.timeZone)}] ${question}` }] });

    const system = systemPrompt(clock, index, recalled, windows);
    const sources: Source[] = [];
    const searches: string[] = [];
    let answer = '';
    let model: string | undefined; // stick to one model within a turn when possible

    // 3. Model loop: stream text as it comes; run searches when it asks for them.
    try {
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const lastRound = round === MAX_ROUNDS - 1;
        const opened = await this.openStream(
          {
            contents,
            config: {
              systemInstruction: system,
              tools: [searchTool],
              toolConfig: lastRound ? { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } } : undefined,
              temperature: 0.3,
            },
          },
          model,
        );
        model = opened.model;
        const stream = opened.stream;

        const modelParts: Part[] = [];
        const calls: { id?: string; args: Record<string, unknown> }[] = [];
        for await (const chunk of stream) {
          for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
            modelParts.push(part); // kept whole so thought signatures go back unchanged
            if (part.text && !part.thought) {
              answer += part.text;
              yield { type: 'delta', text: part.text };
            }
            if (part.functionCall?.name === 'web_search') {
              calls.push({ id: part.functionCall.id, args: part.functionCall.args ?? {} });
            }
          }
        }
        if (!calls.length) break;

        contents.push({ role: 'model', parts: modelParts });
        const responses: Part[] = [];
        for (const call of calls) {
          const queries = (Array.isArray(call.args.queries) ? call.args.queries : [call.args.queries])
            .filter((q): q is string => typeof q === 'string' && q.trim().length > 0)
            .slice(0, 5);
          const recency = (call.args.recency as Recency) || 'any';
          searches.push(...queries);
          yield { type: 'search', queries };
          const ran = await searchAll(queries, recency);
          const failed = ran.filter((r) => r.error).map((r) => r.error);
          responses.push({
            functionResponse: {
              id: call.id,
              name: 'web_search',
              response: {
                searches: formatResults(ran, sources),
                ...(failed.length ? { errors: failed } : {}),
                ...(ran.every((r) => !r.items.length)
                  ? {
                      note: 'SEARCH RETURNED NOTHING. Tell the user plainly that you could not check live sources, and that anything you add comes from training data and may be out of date. Do not present prices or versions as current.',
                    }
                  : {}),
              },
            },
          });
        }
        contents.push({ role: 'user', parts: responses });
        if (answer && !answer.endsWith('\n')) {
          answer += '\n\n';
          yield { type: 'delta', text: '\n\n' };
        }
      }
    } catch (err) {
      const msg = String((err as Error).message ?? err);
      const friendly = /429|RESOURCE_EXHAUSTED|quota/i.test(msg)
        ? 'The model is rate-limited right now (free tier). Wait a minute and ask again.'
        : /503|UNAVAILABLE|overloaded|high demand/i.test(msg)
          ? 'Every configured model is overloaded right now. Try again in a moment.'
        : /API key|PERMISSION_DENIED|401|403/i.test(msg)
          ? 'The Gemini API key is missing or invalid. Set GEMINI_API_KEY in .env.'
          : `Something went wrong: ${clip(msg, 300)}`;
      yield { type: 'error', message: friendly };
      return; // a failed turn is not saved: it would pollute memory
    }

    // Only list sources the answer actually cites.
    // citations come as [2] or [3, 4, 10]
    const cited = new Set(
      [...answer.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)].flatMap((m) => m[1].split(',').map((n) => Number(n.trim()))),
    );
    const used = sources.filter((s) => cited.has(s.n));
    if (used.length) yield { type: 'sources', sources: used };

    const turnId = this.memory.add({ createdAt: nowMs, question, answer: answer.trim(), sources: used, searches });
    yield { type: 'done', turnId, ms: Date.now() - started, when: formatTime(nowMs, clock.timeZone), model };
  }
}
