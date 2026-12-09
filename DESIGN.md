# Design

A chat agent with one tool, web search, that remembers what you asked and when.

## How it works

One message goes through four steps:

1. **Resolve dates (code, ~1 ms).** `chrono-node` turns "on Monday", "last Tuesday", "3 November" or "in November" into exact windows in the user's timezone. Memory questions are about the past, so a date that lands in the future is moved back ("Monday" said on a Wednesday is two days ago). "Today" and "now" are skipped: they point at the present.
2. **Recall (SQLite, ~1 ms).** Every turn is stored as one row: question, answer, sources, searches, timestamp. Recall takes turns inside the named windows first, then turns on the same topic via SQLite FTS5 (BM25, porter stemming, date and filler words removed). The model gets three layers of memory:
   - the last few turns (within 3 hours) as real chat history, each stamped with its time;
   - a one-line index of every earlier question with its date, so "what have I asked you?" always works;
   - the recalled turns in full: question, answer and the sources used then.
3. **Answer (Gemini, streamed).** The model decides whether to search. `web_search` takes 1-5 queries (one per topic) and an optional recency filter, and runs them in parallel, so a question about three products is one round, not three. Results are numbered across the turn so citations `[n]` stay stable. At most two search rounds, then tools are switched off and the model must answer.
4. **Save.** The answer, the sources it actually cites and the queries are written back as a new turn. Failed turns are not saved, so errors never become memories.

The UI streams tokens and shows each step as it happens ("Remembered Mon 7 Dec", "Searching …"), so a 4-second answer feels fast.

## Why this way

- **Memory is retrieval done in code, not a tool.** The challenge allows one tool. More importantly, a "recall" tool would cost the model an extra round trip on exactly the questions where it matters. Date parsing is deterministic and testable; asking the model to work out "last Tuesday" is neither.
- **Turn = unit of memory.** "Is your answer still correct?" needs the old answer *and* its sources next to the question. Storing turns (not loose messages or embeddings) keeps that together and makes "what did I ask on X" a range query on an indexed column.
- **Index plus detail.** The one-line index is cheap (≈40 lines) and stops the model from saying "I have no record" when the user's date is slightly off; the full turns give it what it needs to compare.
- **One model call in the common case.** No planner or router call. The model calls search only when it needs it, so small talk and stable facts answer in about a second.
- **Search backends are swappable.** Tavily when a key is set (clean snippets, recency filter). Without it, search runs through Gemini's Google Search grounding, so the whole agent runs on one free key. Results are cached for 10 minutes because follow-ups repeat queries.
- **Model fallback instead of retries.** SDK retries are off. If a model returns a quota or overload error, the call moves straight to the next model in `GEMINI_FALLBACK_MODELS` (each has its own quota) and the failed one rests for a minute. In testing, a rate-limited turn dropped from 108 s of hidden backoff to under 20 s. The UI shows which model answered.
- **Plain Node.** `node:http`, `node:sqlite`, server-sent events and one HTML file. No framework to explain, nothing to build.

## Considered and rejected

- **Vector embeddings for memory.** Memory questions here are mostly *by date* or name a product ("Postgres hosting"). BM25 over a few hundred turns is exact, instant and free. Embeddings would add a second API, latency and fuzzy matches on prices and names.
- **A planner LLM call before answering** (classify, rewrite, pick dates). Better routing in theory; in practice +1-2 s on every message, and the date work is done better by code.
- **Summarising old conversations.** Summaries lose the exact numbers a "what changed?" question needs. Raw turns are short enough to keep.
- **The model's built-in search as the only search.** It hides queries and sources from the agent loop, so you cannot show steps, cache, filter by recency or cite consistently. Kept only as a fallback backend behind the same tool.
- **LangChain / an agent framework.** The loop is ~80 lines; a framework would hide the parts that are being judged.

## With another week

- **Evals.** A dataset of dated conversations replayed with a fake clock (the agent already takes the clock as input, see `npm run seed`), scored for recall accuracy, citation faithfulness and latency.
- **Fetch pages, not just snippets,** for pricing questions: snippets often miss the plan table. Fetch the top 2 results, extract the pricing section, cache by URL.
- **Remember entities, not only text.** When an answer lists products ("5 CRM tools"), store them as structured items, so "has any of them changed?" can re-check each one by name.
- **Track changes over time.** Store the prices found per product and date, so the agent can say "€19 on 2 Dec, €25 today" from its own records.
- **Multi-user and auth,** and a per-user timezone stored on the server.
