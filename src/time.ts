import * as chrono from 'chrono-node';

/** The user's clock: the instant "now" plus where they are. */
export interface Clock {
  now: Date;
  timeZone: string; // IANA name, used for display
  offsetMinutes: number; // minutes east of UTC, used for date math
}

/** A past period the user referred to, e.g. "on Monday" -> that whole day. */
export interface TimeWindow {
  text: string;
  start: number; // ms, inclusive
  end: number; // ms, exclusive
  label: string;
}

const DAY = 86_400_000;
// "today" and "now" point at the present, not at a past conversation.
const PRESENT = /^(today|now|right now|currently|tonight|this morning|this evening)$/i;

function startOfLocalDay(ms: number, offsetMinutes: number): number {
  const local = ms + offsetMinutes * 60_000;
  return local - (((local % DAY) + DAY) % DAY) - offsetMinutes * 60_000;
}

export function formatTime(ms: number, timeZone: string, withTime = true): string {
  const opts: Intl.DateTimeFormatOptions = {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone,
  };
  if (withTime) Object.assign(opts, { hour: '2-digit', minute: '2-digit', hour12: false });
  try {
    return new Intl.DateTimeFormat('en-GB', opts).format(ms);
  } catch {
    return new Intl.DateTimeFormat('en-GB', { ...opts, timeZone: 'UTC' }).format(ms) + ' UTC';
  }
}

/**
 * Turns phrases like "on Monday", "last Tuesday", "3 November" or "last week"
 * into concrete time windows in the user's timezone. This runs before the
 * model so recall is deterministic and costs no extra LLM call.
 * Memory questions are about the past, so a date that lands in the future
 * ("Monday" said on a Wednesday, "3 November" said in October) is moved back.
 */
export function resolveTimeRefs(text: string, clock: Clock): TimeWindow[] {
  const nowMs = clock.now.getTime();
  const todayStart = startOfLocalDay(nowMs, clock.offsetMinutes);
  const results = chrono.parse(
    text,
    { instant: clock.now, timezone: clock.offsetMinutes },
    { forwardDate: false },
  );

  const windows: TimeWindow[] = [];
  for (const r of results) {
    if (PRESENT.test(r.text.trim())) continue;
    let ms = r.start.date().getTime();
    const dayKnown = r.start.isCertain('day') || r.start.isCertain('weekday');
    const monthOnly = !dayKnown && r.start.isCertain('month');

    if (ms > nowMs) {
      if (r.start.isCertain('weekday') && !r.start.isCertain('month')) ms -= 7 * DAY;
      else if (!r.start.isCertain('year')) {
        const d = new Date(ms);
        d.setUTCFullYear(d.getUTCFullYear() - 1);
        ms = d.getTime();
      }
    }

    let start: number;
    let end: number;
    if (r.end) {
      start = startOfLocalDay(ms, clock.offsetMinutes);
      end = startOfLocalDay(r.end.date().getTime(), clock.offsetMinutes) + DAY;
    } else if (monthOnly) {
      const d = new Date(ms + clock.offsetMinutes * 60_000);
      const first = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
      const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
      start = first - clock.offsetMinutes * 60_000;
      end = next - clock.offsetMinutes * 60_000;
    } else if (dayKnown) {
      start = startOfLocalDay(ms, clock.offsetMinutes);
      end = start + DAY;
    } else {
      // vague ("last week", "a few days ago"): a week-wide window around it
      start = startOfLocalDay(ms, clock.offsetMinutes) - 3 * DAY;
      end = start + 7 * DAY;
    }
    if (start >= todayStart + DAY) continue; // still in the future: not a memory reference
    end = Math.min(end, nowMs + 1);

    const label = monthOnly
      ? new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: clock.timeZone }).format(start + DAY)
      : end - start <= DAY
        ? formatTime(start, clock.timeZone, false)
        : `${formatTime(start, clock.timeZone, false)} to ${formatTime(end - 1, clock.timeZone, false)}`;
    windows.push({ text: r.text, start, end, label });
  }
  return windows;
}
