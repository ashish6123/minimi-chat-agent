import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { TimeWindow } from './time.js';

export interface Source {
  n: number;
  title: string;
  url: string;
  published?: string;
}

/** One exchange: what the user asked, when, and what we answered. */
export interface Turn {
  id: number;
  createdAt: number;
  question: string;
  answer: string;
  sources: Source[];
  searches: string[];
}

interface Row {
  id: number;
  created_at: number;
  question: string;
  answer: string;
  sources: string;
  searches: string;
}

const toTurn = (r: Row): Turn => ({
  id: r.id,
  createdAt: r.created_at,
  question: r.question,
  answer: r.answer,
  sources: JSON.parse(r.sources),
  searches: JSON.parse(r.searches),
});

// Words that say *when* or *how* rather than *what*: they would match every turn.
const STOP = new Set(
  `the and for are was were you your our has have had did does what when where which who why how
  this that these those with from into about any some since still today now ago last next week month
  year day days ask asked told tell said say answer answered question questions correct right again
  monday tuesday wednesday thursday friday saturday sunday january february march april may june july
  august september october november december jan feb mar apr jun jul aug sep sept oct nov dec yesterday
  changed change anything something them they their can could would should will just also there here
  been being its it's let's lets me my mine i'm we us`.split(/\s+/),
);

export function keywords(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9][a-z0-9+.#-]*/g) ?? [];
  return [...new Set(words.map((w) => w.replace(/[.-]+$/, '')).filter((w) => w.length >= 3 && !STOP.has(w)))];
}

export class Memory {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY,
        created_at INTEGER NOT NULL,
        question TEXT NOT NULL,
        answer TEXT NOT NULL,
        sources TEXT NOT NULL DEFAULT '[]',
        searches TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS turns_time ON turns(created_at);
      CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
        question, answer, content='turns', content_rowid='id', tokenize='porter unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS turns_ai AFTER INSERT ON turns BEGIN
        INSERT INTO turns_fts(rowid, question, answer) VALUES (new.id, new.question, new.answer);
      END;
    `);
  }

  add(t: Omit<Turn, 'id'>): number {
    const r = this.db
      .prepare('INSERT INTO turns (created_at, question, answer, sources, searches) VALUES (?, ?, ?, ?, ?)')
      .run(t.createdAt, t.question, t.answer, JSON.stringify(t.sources), JSON.stringify(t.searches));
    return Number(r.lastInsertRowid);
  }

  /** The live conversation: recent turns, sent to the model as real chat history. */
  recent(before: number, limit = 6, maxAgeMs = 3 * 3_600_000): Turn[] {
    const rows = this.db
      .prepare('SELECT * FROM turns WHERE created_at <= ? AND created_at > ? ORDER BY created_at DESC LIMIT ?')
      .all(before, before - maxAgeMs, limit) as unknown as Row[];
    return rows.map(toTurn).reverse();
  }

  /** One line per past question, so the model always knows what was asked and when. */
  index(before: number, limit = 40): Turn[] {
    const rows = this.db
      .prepare('SELECT * FROM turns WHERE created_at <= ? ORDER BY created_at DESC LIMIT ?')
      .all(before, limit) as unknown as Row[];
    return rows.map(toTurn).reverse();
  }

  inWindow(w: TimeWindow, limit = 8): Turn[] {
    const rows = this.db
      .prepare('SELECT * FROM turns WHERE created_at >= ? AND created_at < ? ORDER BY created_at LIMIT ?')
      .all(w.start, w.end, limit) as unknown as Row[];
    return rows.map(toTurn);
  }

  /** Full-text search over past questions and answers, best match first. */
  search(text: string, before: number, limit = 4): Turn[] {
    const words = keywords(text);
    if (!words.length) return [];
    const match = words.map((w) => `"${w.replace(/"/g, '')}"*`).join(' OR ');
    const rows = this.db
      .prepare(
        `SELECT t.* FROM turns_fts f JOIN turns t ON t.id = f.rowid
         WHERE turns_fts MATCH ? AND t.created_at <= ?
         ORDER BY bm25(turns_fts, 3.0, 1.0) LIMIT ?`,
      )
      .all(match, before, limit) as unknown as Row[];
    return rows.map(toTurn);
  }

  /**
   * What the model should see in full for this message: turns from any period
   * the user named, then turns about the same topic. Dated turns come first
   * because "what did I ask on Monday" is answered by date, not by topic.
   */
  recall(text: string, windows: TimeWindow[], before: number, skip: Set<number>, max = 6): Turn[] {
    const out = new Map<number, Turn>();
    const push = (t: Turn) => {
      if (!skip.has(t.id) && out.size < max) out.set(t.id, t);
    };
    for (const w of windows) {
      const inside = this.inWindow(w, 20);
      const topical = new Set(this.search(text, before, 20).map((t) => t.id));
      // inside a busy day, prefer the turns that share the topic
      inside.sort((a, b) => Number(topical.has(b.id)) - Number(topical.has(a.id)));
      inside.forEach(push);
    }
    this.search(text, before).forEach(push);
    return [...out.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  all(limit = 200): Turn[] {
    const rows = this.db.prepare('SELECT * FROM turns ORDER BY created_at DESC LIMIT ?').all(limit) as unknown as Row[];
    return rows.map(toTurn).reverse();
  }

  clear(): void {
    this.db.exec(`DELETE FROM turns; INSERT INTO turns_fts(turns_fts) VALUES ('rebuild');`);
  }
}
