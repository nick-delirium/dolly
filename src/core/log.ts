/**
 * `log.jsonl`: the append-only record task.md is rendered from.
 *
 * task.md used to be both the human document and the parsed database, which
 * cost four shipped bugs of one class (prose impersonating structure) and made
 * every write a merge conflict: each one touched `updated`, the step counter
 * and the log tail. Now task.md is generated and never parsed back once a task
 * has a log; the log is one JSON object per line, appended, and git merges it
 * as a union (`.dolly/.gitattributes`).
 *
 * An event is a DIFF of the task's state, taken in `saveTask` — the one place
 * every writer already goes through — so the writers keep building task.md the
 * way they always did, and the log records what changed:
 *
 *   base   first line: meta + the body verbatim (creation, or the v8 migration)
 *   set    scalar meta (title, slug, status, owner, tags, created, digest)
 *   add    set-union lists (collaborators, sessions)
 *   inc    counters — `steps` summed, so two teammates' offline steps both count
 *   spec   (v2) the spec version this event wrote; folded as a max
 *   lead   the text before the first `## ` section, raw
 *   sec    whole sections by name, raw
 *   log    text appended to the Log section — what nearly every write is
 *   crit   (v2) criteria ticked, unticked, dropped or appended, keyed by their text
 *   body   the whole body, raw: the fallback when nothing finer reproduces it
 *
 * Event format v2 (store v9) is what makes concurrent offline writes commute
 * after a union merge. v1 events keep their exact old meaning, so a log
 * written before v9 folds to the byte-identical task.md it always did:
 *  - order is a logical clock `c` (max seen + 1), not the wall clock: one
 *    machine two days ahead no longer outranks everything written after it.
 *    v1 events take their rank in the old (`at`, line) order as their clock;
 *  - the first Log write is an append like every other, not a replace of the
 *    `_no steps yet_` placeholder — two first writes made offline both stay;
 *  - a tick is `crit`, not a rewrite of the section: alice's #1 and bob's #2
 *    both stay ticked. So is an append (`{add}`) and a removal (`{drop}`, by
 *    text and occurrence): two branches' new criteria both stay, and a replace
 *    removes only what its writer meant to, never a criterion it had not seen;
 *  - events with the same clock are concurrent: they settle by time, then by
 *    the line's own text — never by where a merge happened to put them, so
 *    both merge directions fold to the same task.md;
 *  - `spec` is a max, not a sum: two offline bumps to v2 are v2, not v3;
 *  - a v2 `sec.Log`/`body` replace (the last resort) cannot erase a log line:
 *    any appended line the replacement does not contain is put back after it.
 * `updated` is the newest `at` that is not in the future (past a slack), so a
 * skewed clock cannot freeze it.
 */
import path from 'node:path';
import { appendLine, exists, readTextOr, writeText } from './fsx.js';
import { assertLocksHeld } from './lock.js';
import { setBlock, stringifyFrontmatter, type Front } from './md.js';
import { stepRefs, type StepRefs } from './steplog.js';
import { shortStamp } from './time.js';
import type { TaskMeta } from './types.js';
import { EVENT_VERSION, eventProblem } from './validate.js';

export { EVENT_VERSION };
export type { StepRefs };

export const LOG_FILE = 'log.jsonl';
const SEC_LOG = 'Log';

export function logFile(dir: string): string {
  return path.join(dir, LOG_FILE);
}

export function hasEventLog(dir: string): boolean {
  return exists(logFile(dir));
}

type Scalar = 'id' | 'title' | 'slug' | 'status' | 'owner' | 'created' | 'digest';
const SCALARS: Scalar[] = ['id', 'title', 'slug', 'status', 'owner', 'created', 'digest'];

export interface CritFlip {
  /** the criterion's text, as written after its checkbox */
  text: string;
  /** which of several criteria with this exact text, 0 = the first */
  nth: number;
  checked: boolean;
}

/** remove the `nth` criterion saying `drop` — nothing, when there is no such line */
export interface CritDrop {
  drop: string;
  nth: number;
}

/** append `- [ ] <add>` (`[x]` when checked) — nothing, when a criterion already says it */
export interface CritAdd {
  add: string;
  checked?: boolean;
}

/**
 * One change to the Success Criteria list, keyed by what a criterion says, so
 * two branches' changes to the list commute after a union: alice's append and
 * bob's both stay, a drop takes only the line its writer meant, and a tick on
 * a line another branch dropped finds nothing instead of bringing it back.
 */
export type CritOp = CritFlip | CritDrop | CritAdd;

export interface TaskEvent {
  v: 1 | 2;
  at: string;
  by: string;
  /** v2: logical clock — one more than the highest the writer saw */
  c?: number;
  base?: { meta: TaskMeta; body: string };
  set?: Partial<Pick<TaskMeta, Scalar>> & { tags?: string[] };
  add?: { collaborators?: string[]; sessions?: string[] };
  inc?: { steps?: number; spec_version?: number };
  spec?: number;
  lead?: string;
  sec?: Record<string, string>;
  log?: string;
  crit?: CritOp[];
  body?: string;
}

/** an event clocked more than this ahead of now is a skewed clock, not news */
export const FUTURE_SLACK_MS = 3_600_000;

/* ------------------------------ reading/writing --------------------------- */

export interface LogProblem {
  /** 1-based line in the file */
  line: number;
  code: 'torn-line' | 'bad-json' | 'bad-event' | 'extra-base' | 'no-base' | 'future';
  message: string;
}

export interface EventsRead {
  /** fold order, the base first; empty when there is no usable base */
  events: TaskEvent[];
  /** usable events that are not a base — what a missing base would replay */
  others: number;
  problems: LogProblem[];
}

/**
 * Every usable event, in fold order, and what was wrong with the rest. A line
 * that does not parse or has the wrong shape is skipped, never fatal.
 *
 * The base is the FIRST base line in the file. A task's base is written once,
 * as its first line, and a union merge keeps each side's first line first; any
 * later base — a hand-made line, a crashed restart — is ignored and reported.
 * (Choosing the earliest `at` let any early-dated line take the task over.)
 */
export function readEventsReport(dir: string, now = Date.now()): EventsRead {
  const raw = readTextOr(logFile(dir));
  const lines = raw.split('\n');
  const problems: LogProblem[] = [];
  const ok: { e: TaskEvent; i: number; c: number; line: string }[] = [];
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      const torn = i === lines.length - 1;
      problems.push({ line: i + 1, code: torn ? 'torn-line' : 'bad-json', message: torn ? 'last line is cut short (a crashed write) — skipped' : 'not JSON — skipped' });
      return;
    }
    const why = eventProblem(obj);
    if (why) {
      problems.push({ line: i + 1, code: 'bad-event', message: `${why} — skipped` });
      return;
    }
    const e = obj as TaskEvent;
    if (Date.parse(e.at) > now + FUTURE_SLACK_MS) {
      problems.push({ line: i + 1, code: 'future', message: `stamped ${e.at}, in the future — a skewed clock; it no longer counts as the newest activity` });
    }
    ok.push({ e, i, c: 0, line });
  });
  const bases = ok.filter((x) => x.e.base);
  for (const extra of bases.slice(1)) {
    problems.push({ line: extra.i + 1, code: 'extra-base', message: 'a second base line — ignored; the first one in the file starts the task' });
  }
  const rest = ok.filter((x) => !x.e.base);
  if (!bases.length) {
    if (rest.length) problems.push({ line: 1, code: 'no-base', message: `no base line, but ${rest.length} event(s) — the first line was lost; restore it from git` });
    return { events: [], others: rest.length, problems };
  }
  // v1 events take their rank in the old order as their clock, so a log
  // written only by v1 folds exactly as before
  rest
    .filter((x) => x.e.v === 1)
    .sort((a, b) => a.e.at.localeCompare(b.e.at) || a.i - b.i)
    .forEach((x, k) => (x.c = k + 1));
  for (const x of rest) if (x.e.v === 2) x.c = x.e.c!;
  // concurrent events (same clock) settle by time — but a future stamp never
  // wins that tie — and then by the line itself, compared as code units (the
  // same on every machine). Not by position: a union merge puts ours before
  // theirs, so the two clones of one merge held their lines in opposite orders
  // and folded two different task.md files.
  const trusted = (at: string) => (Date.parse(at) > now + FUTURE_SLACK_MS ? '' : at);
  const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  rest.sort((a, b) => a.c - b.c || trusted(a.e.at).localeCompare(trusted(b.e.at)) || byText(a.line, b.line) || a.i - b.i);
  return { events: [bases[0].e, ...rest.map((x) => x.e)], others: rest.length, problems };
}

/** Every usable event, in fold order (see {@link readEventsReport}). */
export function readEvents(dir: string): TaskEvent[] {
  return readEventsReport(dir).events;
}

/** the clock the next event takes: one past every event already in the log */
export function nextClock(events: TaskEvent[]): number {
  let v1 = 0;
  let max = 0;
  for (const e of events) {
    if (e.base) continue;
    if (e.v === 1) v1++;
    else if (e.c! > max) max = e.c!;
  }
  return Math.max(v1, max) + 1;
}

export function appendEvent(dir: string, e: TaskEvent): void {
  assertLocksHeld();
  appendLine(logFile(dir), JSON.stringify(e));
}

/* ----------------------------------- body --------------------------------- */

interface Chunks {
  lead: string;
  /** `## <name>` sections in order; raw = everything after the heading line */
  secs: { name: string; raw: string }[];
}

export function splitBody(body: string): Chunks {
  const parts = body.split(/^(?=## )/m);
  const lead = parts[0].startsWith('## ') ? '' : parts.shift()!;
  return {
    lead,
    secs: parts.map((p) => {
      const nl = p.indexOf('\n');
      const head = nl === -1 ? p : p.slice(0, nl);
      return { name: head.replace(/^##\s+/, '').trim(), raw: nl === -1 ? '' : p.slice(nl) };
    }),
  };
}

function joinBody(c: Chunks): string {
  return c.lead + c.secs.map((s) => `## ${s.name}${s.raw}`).join('');
}

/** the placeholder a fresh section holds; an append replaces it */
export const PLACEHOLDER = /^_[^\n]*_$/;

/** v1: the Log section's raw text with `extra` appended the way appendToSection does it */
function appendLogRaw(raw: string, extra: string): string {
  return `\n\n${raw.trim()}${extra}\n\n`;
}

/** v2: the same, except an empty or placeholder section is replaced, not appended to */
function appendLogV2(raw: string, extra: string): string {
  const cur = raw.trim();
  if (!cur || PLACEHOLDER.test(cur)) return `\n\n${extra.replace(/^\n+/, '')}\n\n`;
  return `\n\n${cur}${extra}\n\n`;
}

/** a checkbox line: prefix, box, after-box, text */
export const CHECKBOX = /^(\s*[-*]\s+\[)([ xX])(\]\s*)(.*)$/;

const SEC_CRITERIA = 'Success Criteria';
const isCriteria = (name: string) => name.toLowerCase() === SEC_CRITERIA.toLowerCase();

/** Apply criteria ops in order, each to the list as the ones before it left it. */
function applyCrit(c: Chunks, ops: CritOp[]): void {
  let s = c.secs.find((x) => isCriteria(x.name));
  if (!s) {
    // only an append has something to keep when a concurrent write removed
    // the whole section: the criterion comes back with the section around it
    if (!ops.some((o) => 'add' in o)) return;
    s = { name: SEC_CRITERIA, raw: '' };
    c.secs.push(s);
  }
  const lines = s.raw.split('\n');
  /** the line index of the nth criterion saying `text`, or -1 */
  const find = (text: string, nth: number) => {
    let seen = 0;
    for (let i = 0; i < lines.length; i++) {
      const m = CHECKBOX.exec(lines[i]);
      if (m && m[4].trim() === text && seen++ === nth) return i;
    }
    return -1;
  };
  let reshaped = false;
  for (const op of ops) {
    if ('add' in op) {
      // the same criterion appended on two branches is one line
      if (find(op.add, 0) !== -1) continue;
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      lines.push(`- [${op.checked ? 'x' : ' '}] ${op.add}`);
      reshaped = true;
    } else if ('drop' in op) {
      const i = find(op.drop, op.nth);
      if (i === -1) continue;
      lines.splice(i, 1);
      reshaped = true;
    } else {
      const i = find(op.text, op.nth);
      if (i === -1) continue;
      const m = CHECKBOX.exec(lines[i])!;
      // a box already in the wanted state keeps its exact character
      if ((m[2] !== ' ') !== op.checked) lines[i] = `${m[1]}${op.checked ? 'x' : ' '}${m[3]}${m[4]}`;
    }
  }
  // a line added or dropped leaves the section spaced the way setSection
  // writes it — what the writer's own copy holds; a flip changes one character
  s.raw = reshaped ? `\n\n${lines.join('\n').trim()}\n\n` : lines.join('\n');
}

/**
 * The criteria ops that turn section `a` into `b`, or null when no list of
 * them reproduces it exactly (prose changed, a line was reworded in place).
 * Kept: the longest run of `b`'s first criteria found in order in `a`, each
 * as it was or with its box flipped. Every other criterion of `a` is dropped,
 * and every one of `b` after that run appended — so a criterion inserted
 * mid-list, or a reorder, is its followers dropped and appended again.
 */
function critOps(a: string, b: string): CritOp[] | null {
  const boxes = (raw: string) =>
    raw.split('\n').flatMap((line) => {
      const m = CHECKBOX.exec(line);
      return m ? [{ line, m, text: m[4].trim(), checked: m[2] !== ' ' }] : [];
    });
  const was = boxes(a);
  const now = boxes(b);
  const flipped = (w: (typeof was)[number]) => `${w.m[1]}${w.checked ? ' ' : 'x'}${w.m[3]}${w.m[4]}`;
  const kept = new Map<number, boolean>();
  let from = 0;
  let q = 0;
  for (; q < now.length; q++) {
    let k = from;
    while (k < was.length && now[q].line !== was[k].line && now[q].line !== flipped(was[k])) k++;
    if (k === was.length) break;
    kept.set(k, now[q].checked);
    from = k + 1;
  }
  // an op's `nth` counts the criteria still there when it applies
  const live = was.map((_, i) => i);
  const nth = (i: number) => live.slice(0, live.indexOf(i)).filter((j) => was[j].text === was[i].text).length;
  const ops: CritOp[] = [];
  for (let i = 0; i < was.length; i++) {
    if (kept.has(i)) continue;
    ops.push({ drop: was[i].text, nth: nth(i) });
    live.splice(live.indexOf(i), 1);
  }
  for (const [i, checked] of kept) if (checked !== was[i].checked) ops.push({ text: was[i].text, nth: nth(i), checked });
  for (const n of now.slice(q)) ops.push(n.checked ? { add: n.text, checked: true } : { add: n.text });
  if (!ops.length) return null;
  const check: Chunks = { lead: '', secs: [{ name: SEC_CRITERIA, raw: a }] };
  applyCrit(check, ops);
  return check.secs[0].raw === b ? ops : null;
}

/**
 * Point the Log's step refs at where the bodies are now: a rolled-up step at
 * `steps.compacted.md`, a dropped one (superseded by a re-import) at nothing.
 * Rendering, never stored — the event keeps what was written, so this is
 * idempotent and a later compaction re-points it.
 */
export function resolveRefs(text: string, refs?: StepRefs): string {
  if (!refs || (!refs.compacted.size && !refs.dropped.size)) return text;
  return text
    .replace(/full: `steps\.md#([^`\s]+)`/g, (m, id: string) => (refs.dropped.has(id) ? `full: _${refs.dropped.get(id)}_` : m))
    .replace(/(?<![\w.])steps\.md#([0-9A-Za-z._~-]+)/g, (m, id: string) => (refs.compacted.has(id) ? `steps.compacted.md#${id}` : m));
}

/** {@link resolveRefs} applied to the Log section of a whole body */
export function resolveBodyRefs(body: string, refs?: StepRefs): string {
  if (!refs || (!refs.compacted.size && !refs.dropped.size)) return body;
  const c = splitBody(body);
  for (const s of c.secs) if (s.name === SEC_LOG) s.raw = resolveRefs(s.raw, refs);
  return joinBody(c);
}

/**
 * After a v2 replace of the Log, put back every appended line the
 * replacement does not hold: a replace written without seeing a teammate's
 * line (it came in through a merge) must not erase it.
 */
function keepAppended(c: Chunks, appended: string[], refs?: StepRefs): void {
  if (!appended.length) return;
  let s = c.secs.find((x) => x.name === SEC_LOG);
  if (!s) {
    s = { name: SEC_LOG, raw: '' };
    c.secs.push(s);
  }
  for (const t of appended) {
    const want = resolveRefs(t.trim(), refs);
    if (!resolveRefs(s.raw, refs).includes(want)) s.raw = appendLogV2(s.raw, t);
  }
}

/* ----------------------------------- fold --------------------------------- */

export interface Folded {
  meta: TaskMeta;
  /** the body with the machine-owned header block refreshed */
  body: string;
}

const trustedAt = (at: string, now: number) => (at && !(Date.parse(at) > now + FUTURE_SLACK_MS) ? at : '');

/**
 * The header block, refreshed — or the body as it is when its markers are
 * broken (a start with no end). A broken header is a problem to report, not a
 * reason the whole task becomes unreadable.
 */
function withHeader(body: string, line: string): string {
  try {
    return setBlock(body, 'header', line);
  } catch {
    return body;
  }
}

export function fold(events: TaskEvent[], refs?: StepRefs, now = Date.now()): Folded | null {
  const first = events[0];
  if (!first?.base) return null;
  const meta: TaskMeta = {
    ...first.base.meta,
    collaborators: [...first.base.meta.collaborators],
    tags: [...first.base.meta.tags],
    sessions: [...(first.base.meta.sessions ?? [])],
  };
  meta.updated = trustedAt(meta.updated, now);
  let chunks = splitBody(first.base.body);
  // every log append, oldest first: what a v2 replace must not erase
  const appended: string[] = [];
  for (const e of events.slice(1)) {
    const v2 = e.v === 2;
    if (e.set) {
      for (const k of SCALARS) if (e.set[k] !== undefined) (meta as any)[k] = e.set[k];
      if (e.set.tags) meta.tags = [...e.set.tags];
    }
    for (const k of ['collaborators', 'sessions'] as const) {
      for (const v of e.add?.[k] ?? []) if (!meta[k].includes(v)) meta[k].push(v);
    }
    if (e.inc?.steps) meta.steps += e.inc.steps;
    if (e.inc?.spec_version) meta.spec_version += e.inc.spec_version;
    if (e.spec && e.spec > meta.spec_version) meta.spec_version = e.spec;
    if (e.body !== undefined) {
      chunks = splitBody(e.body);
      if (v2) keepAppended(chunks, appended, refs);
    }
    if (e.lead !== undefined) chunks.lead = e.lead;
    for (const [name, raw] of Object.entries(e.sec ?? {})) {
      const s = chunks.secs.find((x) => x.name === name);
      if (s) s.raw = raw;
      else chunks.secs.push({ name, raw });
      if (v2 && name === SEC_LOG) keepAppended(chunks, appended, refs);
    }
    if (e.log) {
      const s = chunks.secs.find((x) => x.name === SEC_LOG);
      const add = v2 ? appendLogV2 : appendLogRaw;
      if (s) s.raw = add(s.raw, e.log);
      else chunks.secs.push({ name: SEC_LOG, raw: add('', e.log) });
      appended.push(e.log);
    }
    if (e.crit) applyCrit(chunks, e.crit);
    const at = trustedAt(e.at, now);
    if (at > meta.updated) meta.updated = at;
  }
  const body = resolveBodyRefs(joinBody(chunks), refs);
  return { meta, body: withHeader(body, headerLine(meta)) };
}

/**
 * The span of time over which `fold(events, refs, now)` gives the same result:
 * an event counts as "in the future" until its stamp minus FUTURE_SLACK_MS, so
 * the fold only changes when the clock crosses one of those points. Anything
 * that keeps a fold for later (the task cache) holds it only inside this
 * window — the clock moving forward or being set back both re-fold.
 */
export function foldWindow(events: TaskEvent[], now = Date.now()): { from: number; until: number } {
  let from = -Infinity;
  let until = Infinity;
  const at = (s: string | undefined) => {
    const t = Date.parse(s ?? '') - FUTURE_SLACK_MS;
    if (!Number.isFinite(t)) return;
    if (t <= now) from = Math.max(from, t);
    else until = Math.min(until, t);
  };
  if (events[0]?.base) at(events[0].base.meta.updated);
  for (const e of events.slice(1)) at(e.at);
  return { from, until };
}

/* ------------------------------------ diff -------------------------------- */

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The v2 event that turns `prev` into `next`, or null when nothing changed.
 * The caller checks the fold reproduces `next` and falls back to a `body` op.
 */
export function diffEvent(prev: Folded, next: Folded, at: string, by: string, c: number): TaskEvent | null {
  const e: TaskEvent = { v: EVENT_VERSION as 2, at, by, c };
  const set: TaskEvent['set'] = {};
  for (const k of SCALARS) if ((next.meta as any)[k] !== (prev.meta as any)[k]) (set as any)[k] = (next.meta as any)[k];
  if (!sameList(next.meta.tags, prev.meta.tags)) set.tags = [...next.meta.tags];
  if (Object.keys(set).length) e.set = set;
  const add: NonNullable<TaskEvent['add']> = {};
  for (const k of ['collaborators', 'sessions'] as const) {
    const fresh = next.meta[k].filter((v) => !prev.meta[k].includes(v));
    if (fresh.length) add[k] = fresh;
  }
  if (Object.keys(add).length) e.add = add;
  if (next.meta.steps !== prev.meta.steps) e.inc = { steps: next.meta.steps - prev.meta.steps };
  if (next.meta.spec_version > prev.meta.spec_version) e.spec = next.meta.spec_version;

  // the header block is rendered from meta: never part of a diff
  const strip = (b: string) => withHeader(b, '');
  const a = splitBody(strip(prev.body));
  const b = splitBody(strip(next.body));
  const names = (c: Chunks) => c.secs.map((s) => s.name).join('\u0000');
  if (names(a) !== names(b) && !(names(b).startsWith(names(a)) && b.secs.length > a.secs.length)) {
    e.body = strip(next.body);
  } else {
    if (a.lead !== b.lead) e.lead = b.lead;
    const sec: Record<string, string> = {};
    for (const s of b.secs) {
      const old = a.secs.find((x) => x.name === s.name);
      if (old && old.raw === s.raw) continue;
      if (s.name === SEC_LOG && old) {
        const o = old.raw.trim();
        const n = s.raw.trim();
        if ((!o || PLACEHOLDER.test(o)) && n && !PLACEHOLDER.test(n) && appendLogV2(old.raw, `\n${n}`) === s.raw) {
          e.log = `\n${n}`;
          continue;
        }
        if (o && !PLACEHOLDER.test(o) && n.startsWith(o) && appendLogV2(old.raw, n.slice(o.length)) === s.raw) {
          e.log = n.slice(o.length);
          continue;
        }
      }
      if (old && isCriteria(s.name)) {
        const ops = critOps(old.raw, s.raw);
        if (ops) {
          e.crit = ops;
          continue;
        }
      }
      sec[s.name] = s.raw;
    }
    if (Object.keys(sec).length) e.sec = sec;
  }
  const changed = Object.keys(e).some((k) => !['v', 'at', 'by', 'c'].includes(k));
  return changed ? e : null;
}

/* ---------------------------------- render -------------------------------- */

export function metaToFront(meta: TaskMeta): Front {
  const front: Front = {
    id: meta.id,
    slug: meta.slug,
    title: meta.title,
    status: meta.status,
    owner: meta.owner,
    collaborators: meta.collaborators,
    tags: meta.tags,
    steps: meta.steps,
    spec_version: meta.spec_version,
    created: meta.created,
    updated: meta.updated,
  };
  if (meta.sessions.length) front.sessions = meta.sessions;
  if (meta.digest) front.digest = meta.digest;
  return front;
}

export function headerLine(meta: TaskMeta): string {
  const bits = [
    `\`${meta.status}\``,
    `spec v${meta.spec_version}`,
    `@${meta.owner}`,
    `${meta.steps} step${meta.steps === 1 ? '' : 's'}`,
    `updated ${shortStamp(meta.updated)}`,
  ];
  return bits.join(' · ');
}

export function renderTaskMd(meta: TaskMeta, body: string): string {
  return stringifyFrontmatter(metaToFront(meta)) + (body.startsWith('\n') ? body : `\n${body}`);
}

/** the task as the log says it is, refs pointed at where the step bodies are */
export function foldDir(dir: string): Folded | null {
  return fold(readEvents(dir), stepRefs(dir));
}

/** task.md from the log alone — what `dolly render` writes */
export function renderFromLog(dir: string): string | null {
  const f = foldDir(dir);
  return f ? renderTaskMd(f.meta, f.body) : null;
}

export function writeRendered(dir: string): boolean {
  const out = renderFromLog(dir);
  if (out === null) return false;
  if (readTextOr(path.join(dir, 'task.md')) !== out) writeText(path.join(dir, 'task.md'), out);
  return true;
}
