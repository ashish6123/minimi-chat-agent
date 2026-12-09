import { GoogleGenAI } from '@google/genai';
import { config } from './config.js';

export type Recency = 'any' | 'day' | 'week' | 'month' | 'year';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  published?: string;
}

const TTL_MS = 10 * 60_000;
const TIMEOUT_MS = 8_000; // Tavily only
const cache = new Map<string, { at: number; results: SearchResult[] }>();

/**
 * Runs all queries of one tool call. Tavily: in parallel, one request each.
 * Gemini grounding: one call covering every query, to stay inside free-tier rate limits.
 */
export async function searchAll(queries: string[], recency: Recency): Promise<{ query: string; items: SearchResult[]; error?: string }[]> {
  if (!config.tavilyKey && queries.length > 1) {
    const joined = queries.join(' ; ');
    try {
      return [{ query: joined, items: await webSearch(joined, recency) }];
    } catch (e) {
      return [{ query: joined, items: [], error: String(e) }];
    }
  }
  const settled = await Promise.allSettled(queries.map((q) => webSearch(q, recency)));
  return queries.map((query, i) => {
    const s = settled[i];
    return s.status === 'fulfilled' ? { query, items: s.value } : { query, items: [], error: String(s.reason) };
  });
}

/**
 * One web search. Tavily when a key is set (clean snippets, recency filter),
 * otherwise Gemini's own Google Search grounding, so one free Gemini key is enough.
 * Results are cached for 10 minutes: follow-ups often repeat a query.
 */
export async function webSearch(query: string, recency: Recency = 'any'): Promise<SearchResult[]> {
  const key = `${recency}|${query.trim().toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.results;

  const results = config.tavilyKey ? await tavily(query, recency) : await googleViaGemini(query, recency);
  cache.set(key, { at: Date.now(), results });
  return results;
}

async function tavily(query: string, recency: Recency): Promise<SearchResult[]> {
  const body: Record<string, unknown> = { query, max_results: 6, search_depth: 'basic', include_answer: false };
  if (recency !== 'any') body.time_range = recency;
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.tavilyKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Tavily ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as {
    results?: { title: string; url: string; content: string; published_date?: string }[];
  };
  return (data.results ?? []).map((r) => ({
    title: r.title,
    url: r.url,
    snippet: r.content.slice(0, 700),
    published: r.published_date,
  }));
}

const RECENCY_TEXT: Record<Recency, string> = {
  any: '',
  day: ' Only use sources from the last 24 hours.',
  week: ' Only use sources from the last 7 days.',
  month: ' Only use sources from the last 30 days.',
  year: ' Only use sources from the last 12 months.',
};

let gemini: GoogleGenAI | undefined;
let groundingBlockedUntil = 0; // after a quota error, fail fast instead of waiting on retries

/**
 * Free fallback: Gemini's built-in Google Search grounding, run as a separate
 * small call that only gathers facts. The main agent still decides when to
 * search and does the reasoning, so the architecture is the same with either backend.
 */
async function googleViaGemini(query: string, recency: Recency): Promise<SearchResult[]> {
  if (Date.now() < groundingBlockedUntil) {
    throw new Error('Google Search grounding is not available on this Gemini key (quota). Set TAVILY_API_KEY.');
  }
  gemini ??= new GoogleGenAI({ apiKey: config.geminiKey, httpOptions: { retryOptions: { attempts: 1 } } });
  const res = await gemini.models
    .generateContent({
    model: config.model,
    contents: `Search the web for each of these (separated by ;): ${query}
Today is ${new Date().toISOString().slice(0, 10)}.${RECENCY_TEXT[recency]} Report the relevant facts with exact numbers, names and dates, and say which source each comes from.`,
    config: { tools: [{ googleSearch: {} }], temperature: 0, abortSignal: AbortSignal.timeout(12_000) },
  })
    .catch((e: Error) => {
      if (/429|quota|RESOURCE_EXHAUSTED/i.test(String(e.message))) groundingBlockedUntil = Date.now() + 10 * 60_000;
      throw e;
    });
  const meta = res.candidates?.[0]?.groundingMetadata;
  const chunks = meta?.groundingChunks ?? [];
  const snippets = chunks.map(() => [] as string[]);
  for (const s of meta?.groundingSupports ?? []) {
    for (const i of s.groundingChunkIndices ?? []) if (s.segment?.text) snippets[i]?.push(s.segment.text);
  }
  const results: SearchResult[] = chunks
    .map((c, i) => ({ title: c.web?.title ?? 'source', url: c.web?.uri ?? '', snippet: snippets[i].join(' ').slice(0, 700) }))
    .filter((r) => r.url);
  if (!results.length && res.text) results.push({ title: 'Google Search summary', url: 'https://www.google.com/search?q=' + encodeURIComponent(query), snippet: res.text.slice(0, 1500) });
  return results;
}
