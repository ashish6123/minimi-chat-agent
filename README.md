# Chat agent with web search and dated memory

Ask about anything current. Come back days later and ask "what did I ask you on 3 November?" or "has any of that pricing changed since Monday?". It remembers what you asked, when, what it answered and where that came from, then searches again and tells you what changed.

How it works and why: [DESIGN.md](DESIGN.md).

## Run

Needs Node 22.13 or newer (uses the built-in `node:sqlite`).

```bash
cp .env.example .env   # add GEMINI_API_KEY (free at https://aistudio.google.com/apikey)
npm install
npm run dev            # http://localhost:3000
```

`TAVILY_API_KEY` is optional. Without it, search runs through Gemini's Google Search grounding, so one free key is enough.

## Try the memory

`npm run seed` adds a few past conversations (36, 8 and 2 days ago) by running real questions through the agent with the clock set back. Then ask, for example:

- "What did I ask you 8 days ago? Is your answer still correct today?"
- "Some time ago I asked about Postgres hosting. Has any pricing changed since then?"
- "Of the CRM tools we shortlisted, has any of them shipped something big since?"

`npm run seed -- --reset` clears memory first. "Clear memory" in the UI does the same.

## Other scripts

- `npm test`: date resolution and recall tests
- `npm run typecheck`

## Layout

```
src/time.ts     "last Tuesday" -> exact time window in the user's timezone
src/memory.ts   SQLite + FTS5 store of turns; recall by date and topic
src/search.ts   web_search backends (Tavily, or Google via Gemini) with a cache
src/agent.ts    prompt, tool loop, streaming, saving the turn
src/server.ts   HTTP + server-sent events
public/         single-file chat UI
```
