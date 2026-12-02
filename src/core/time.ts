export function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function shortStamp(iso = nowIso()): string {
  return iso.replace('T', ' ').replace(/:\d{2}Z$/, 'Z');
}

const HOUR = 3_600_000;
const DAY_MS = 24 * HOUR;
const UNIT_MS = { h: HOUR, d: DAY_MS, w: 7 * DAY_MS, m: 30 * DAY_MS } as const;

/**
 * A `--since` value → epoch ms: `12h`, `3d`, `2w`, `6m` (30-day months), a
 * date (your local midnight — days are the ones you lived, as dreams file
 * them) or a full timestamp. One parser for every command that takes a window:
 * recall took d/w/m and dream h/d/w, so `--since 12h` worked in one and not the
 * other.
 */
export function parseWindow(raw: string, now = Date.now()): number {
  const s = raw.trim();
  const rel = /^(\d+)\s*([hdwm])$/i.exec(s);
  if (rel) return now - Number(rel[1]) * UNIT_MS[rel[2].toLowerCase() as keyof typeof UNIT_MS];
  const t = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00`) : /^\d{4}-\d{2}-\d{2}[ T]/.test(s) ? stampMs(s) : NaN;
  if (!Number.isFinite(t)) throw new Error(`--since takes 12h, 3d, 2w, 6m or a date, not "${raw}"`);
  return t;
}

/** Monday 00:00 local of ISO week `2026-W47` */
function weekStart(year: number, week: number): number {
  // Jan 4th is always in week 1; its Monday starts the ISO year
  const jan4 = new Date(year, 0, 4);
  const monday = new Date(year, 0, 4 - ((jan4.getDay() || 7) - 1));
  return new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + (week - 1) * 7).getTime();
}

/**
 * The latest instant a store stamp stands for, in epoch ms — NaN when it is
 * none. Stamps come in four shapes: ISO (`2026-11-20T08:43:00Z`), the log's
 * minute stamp (`2026-11-20 08:43Z`), a dream's day (`2026-11-20`) and week
 * (`2026-W47`). Compared as strings they sort wrongly: `2026-W02` > `2026-11-…`
 * because `W` > `1`, so a January week dream passed `--since 30d` in December.
 * A day or week stands for its last instant, so `--since <that day>` keeps it.
 */
export function stampMs(at: string): number {
  const s = at.trim();
  if (!s) return NaN;
  const week = /^(\d{4})-W(\d{2})$/.exec(s);
  if (week) return weekStart(Number(week[1]), Number(week[2])) + 7 * DAY_MS - 1;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, m - 1, d + 1).getTime() - 1;
  }
  const log = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?Z$/.exec(s);
  if (log) return Date.parse(`${log[1]}T${log[2]}:${log[3] ?? '00'}Z`);
  return Date.parse(s);
}

export function daysSince(iso: string, from = Date.now()): number {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return Infinity;
  return (from - t) / 86_400_000;
}

export function humanAge(iso: string): string {
  const d = daysSince(iso);
  if (!Number.isFinite(d)) return '?';
  if (d < 1 / 24) return 'just now';
  if (d < 1) return `${Math.round(d * 24)}h ago`;
  if (d < 30) return `${Math.round(d)}d ago`;
  return `${Math.round(d / 30)}mo ago`;
}
