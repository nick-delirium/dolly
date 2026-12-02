/**
 * Dreams: the agent "sleeps" on recent work and writes down what it means.
 *
 * Step notes are written mid-task, one slice at a time; nothing ever steps
 * back to ask what the last day of work added up to — which decision held,
 * what went wrong twice, which idea is still floating. A dream does. dolly
 * gathers everything since the last dream (task events, agent-written step
 * notes, spec changes, plan answers, commits, the human's own prompts) and the
 * rules; the agent — in a subagent where it can, so none of it lands in the
 * working conversation — writes the prose; `--save` stores it.
 *
 * Three rules keep it honest and cheap:
 *  - dolly writes no prose and needs no model, as everywhere else;
 *  - dream files are append-only: a second dream on one day is a second block;
 *  - the project brief is the ONE curated facts file, and a dream may only
 *    append to its Lessons section. Every other change to the brief is a
 *    proposal the save echoes back for a human to apply — a summary written
 *    out of sight must not quietly rewrite the Invariants every session reads.
 *
 * By default a session sees one line about dreams. Everything else is on
 * demand: `dolly dream show`, `dolly recall`.
 */
import { forStore } from './redact.js';
import path from 'node:path';
import { exists, isDir, listFiles, readTextOr, writeText } from './fsx.js';
import { gitOut } from './git.js';
import { aliasMap } from './identity.js';
import { allBlocks, appendBlock, getSection } from './md.js';
import { projectDigest, readProject, setProjectSection } from './project.js';
import { parseLog } from './related.js';
import { compactStep } from './render.js';
import type { Store } from './store.js';
import { plan, stepEntries } from './task.js';
import { derived } from './taskcache.js';
import { parseWindow, stampMs } from './time.js';
import { listSessions, parseTranscript } from './transcript.js';
import type { Task } from './types.js';

export const DREAMS_DIR = 'dreams';
/** the material an agent is handed; past this, the least useful parts go first */
export const MATERIAL_CAP = 40_000;
/** a first dream, or one after a long gap, looks back this far by default */
const DEFAULT_WINDOW_H = 24;
/** a dream never reaches further back than this unless `--since` says so */
const MAX_WINDOW_D = 14;
/** the brief section dreams may append to */
export const LESSONS = 'Lessons';
/**
 * Past this many bullets the material asks the agent to propose merging or
 * retiring Lessons. Dreams only ever append, so nothing else stops the
 * section growing; pruning it stays a human's call (a proposal), never dolly's.
 */
export const LESSONS_SOFT_CAP = 20;

export function dreamsDir(store: Store): string {
  return path.join(store.root, DREAMS_DIR);
}

/* --------------------------------- dates --------------------------------- */

const pad = (n: number) => String(n).padStart(2, '0');

/** local calendar date of an instant — dreams are filed by the day you lived */
export function localDay(iso: string | number = Date.now()): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** ISO-8601 week of a YYYY-MM-DD date: `2026-W47`. Week 1 holds the year's first Thursday. */
export function isoWeek(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  const dow = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dow); // the Thursday of this week decides its year
  const year = t.getUTCFullYear();
  const week = Math.ceil(((t.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7);
  return `${year}-W${pad(week)}`;
}

const WEEK = /^(\d{4})-W(\d{2})$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** "12h", "3d", "2w", "6m" or a date/time → epoch ms — the window `dolly recall --since` reads too */
export function parseSinceArg(raw: string, now = Date.now()): number {
  return parseWindow(raw, now);
}

/* ------------------------------ reading dreams --------------------------- */

export interface Dream {
  /** `2026-11-20` or `2026-W47` */
  period: string;
  kind: 'day' | 'week';
  file: string;
  /** the instant the dream covers up to — also its block id */
  through: string;
  from: string;
  by: string;
  /** the prose, headings under the block's own */
  body: string;
}

function readFileDreams(file: string, period: string): Dream[] {
  const kind = WEEK.test(period) ? 'week' : 'day';
  return allBlocks(readTextOr(file), 'dream').map((b) => {
    const covers = /^- covers: (\S+) → (\S+)/m.exec(b.text);
    return {
      period,
      kind,
      file,
      through: covers?.[2] ?? b.id,
      from: covers?.[1] ?? '',
      by: /^## .*· @(\S+)/m.exec(b.text)?.[1] ?? '',
      body: b.text,
    };
  });
}

/** every dream, oldest first */
export function listDreams(store: Store): Dream[] {
  const dir = dreamsDir(store);
  if (!isDir(dir)) return [];
  const out: Dream[] = [];
  for (const name of listFiles(dir)) {
    const period = name.replace(/\.md$/, '');
    if (!name.endsWith('.md') || !(DAY.test(period) || WEEK.test(period))) continue;
    for (const d of readFileDreams(path.join(dir, name), period)) out.push(d);
  }
  return out.sort((a, b) => a.through.localeCompare(b.through));
}

/** a `--through` this far past the clock is a typo or a wrong clock, not a dream */
const FUTURE_SLACK_MS = 5 * 60_000;

/**
 * The newest day dream: where the next one starts. One stamped in the future
 * (saved before `--through` was checked) is passed over: it claimed to cover
 * time that had not happened, and refused every dream after it.
 */
export function lastDayDream(store: Store, now = Date.now()): Dream | null {
  return listDreams(store).filter((d) => d.kind === 'day' && !(Date.parse(d.through) > now + FUTURE_SLACK_MS)).pop() ?? null;
}

/** day dreams whose `through` is still in the future — for `dolly doctor` */
export function futureDreams(store: Store, now = Date.now()): { severity: 'warning'; code: string; file: string; message: string }[] {
  return listDreams(store)
    .filter((d) => Date.parse(d.through) > now + FUTURE_SLACK_MS)
    .map((d) => ({
      severity: 'warning' as const,
      code: 'dream-future',
      file: path.relative(store.root, d.file),
      message: `a dream claims to cover up to ${d.through}, which has not happened yet — it is skipped when the next window is planned`,
    }));
}

/**
 * Bullets under a heading (any level — an H1 `# Lessons` counts) in a dream's
 * prose, each with its wrapped lines and nested bullets joined on: reading
 * only a bullet's first line cut wrapped lessons off mid-sentence.
 */
export function sectionBullets(prose: string, name: RegExp): string[] {
  const out: string[] = [];
  let on = false;
  let cur: string | null = null;
  const flush = () => {
    const t = cur?.replace(/\s+/g, ' ').trim();
    if (t && !/^_?none_?\.?$/i.test(t)) out.push(t);
    cur = null;
  };
  for (const l of prose.split('\n')) {
    const h = /^#{1,6}\s+(.+?)[\s#]*$/.exec(l);
    if (h) {
      flush();
      on = name.test(h[1]);
      continue;
    }
    if (!on) continue;
    const b = /^ ?(?:[-*+]|\d+[.)])\s+(.+)$/.exec(l);
    if (b) {
      flush();
      cur = b[1];
    } else if (!l.trim()) flush();
    else if (cur !== null) cur += ` ${l.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, '')}`;
  }
  flush();
  return out;
}

const LESSONS_HEADING = /^lessons?\b/i;
const PROPOSALS_HEADING = /^proposed brief edits?\b/i;

/* ------------------------------- the material ---------------------------- */

/**
 * What the cap keeps first, and what goes first when it bites. The agent's
 * own handoff notes are the richest material and were dropped first: the
 * events, the commits and every prompt line were always kept, so one busy day
 * printed 57 KB with 240 prompt lines and none of its 6 hand-written notes.
 */
const enum Rank {
  /** what happened on each task: its log lines and plan answers */
  Events = 0,
  /** a step note somebody wrote */
  Note = 1,
  /** the human's own words, one session at a time */
  Prompts = 2,
  Commits = 3,
  /** a turn the importer lifted from a transcript */
  Auto = 4,
}

interface Piece {
  rank: Rank;
  /** epoch ms: within a rank, the newest is kept first */
  at: number;
  /** where it is laid out: a task id, or `commits` / `prompts` */
  group: string;
  text: string;
  /** a shorter stand-in when the whole does not fit (a task's events) */
  stub?: string;
}

/** the oldest and newest log stamp a task holds, or null when it holds none */
function logSpan(t: Task): [number, number] | null {
  let min = Infinity;
  let max = -Infinity;
  for (const e of parseLog(t)) {
    const ms = stampMs(e.at);
    if (!Number.isFinite(ms)) continue;
    min = Math.min(min, ms);
    max = Math.max(max, ms);
  }
  return Number.isFinite(min) ? [min, max] : null;
}

/** the oldest stamp after `after`: needed only when a task's span straddles it */
function oldestStampAfter(t: Task, after: number): number {
  let out = Infinity;
  for (const e of parseLog(t)) {
    const ms = stampMs(e.at);
    if (Number.isFinite(ms) && ms > after) out = Math.min(out, ms);
  }
  return out;
}

function logSpans(store: Store): Map<string, [number, number] | null> {
  const ok = (v: unknown) => v === null || (Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === 'number'));
  return derived(store, 'logspan', (_dir, task) => (task ? logSpan(task) : null), ok);
}

/**
 * Inside the window. Log stamps carry minutes only, so the lower bound is the
 * minute the last dream was saved in: an event in that minute may be shown
 * twice, never dropped.
 */
function within(at: string, fromMs: number, toMs: number): boolean {
  const t = stampMs(at);
  return Number.isFinite(t) && t >= Math.floor(fromMs / 60_000) * 60_000 && t <= toMs;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const demote = (md: string) => md.replace(/^(#{1,4}) /gm, '#$1 ');

function taskPieces(task: Task, fromMs: number, toMs: number, who: (h: string) => string): Piece[] {
  const m = task.meta;
  const events = parseLog(task).filter((e) => within(e.at, fromMs, toMs));
  const steps = stepEntries(task.dir).filter((s) => (s.at ? within(s.at, fromMs, toMs) : false));
  const qa = qaPairs(task).filter((q) => within(q.at, fromMs, toMs));
  if (!events.length && !steps.length && !qa.length) return [];

  const title = `### ${m.id} · ${m.title} (${m.status})`;
  const head = [title, ''];
  for (const e of events) head.push(`- \`${e.at}\` @${who(e.user)}: ${clip(e.text, 300)}`);
  for (const q of qa) head.push(`- plan answer: **${clip(q.q, 200)}** → ${clip(q.a, 400)}`);
  const newest = Math.max(0, ...events.map((e) => stampMs(e.at)).filter(Number.isFinite), ...steps.map((s) => stampMs(s.at)).filter(Number.isFinite));
  const n = events.length + qa.length;
  const out: Piece[] = [
    { rank: Rank.Events, at: newest, group: m.id, text: head.join('\n'), stub: `${title}\n\n_${n} event(s) left out to fit — \`dolly context ${m.id}\`._` },
  ];
  for (const s of steps) {
    // the agent's own handoff note is the richest thing here; an auto-logged
    // turn is a transcript lift, worth a glance at most
    const auto = /^- source: /m.test(s.text) || /_Auto-logged/.test(s.text);
    const body = auto ? clip(compactStep(s.text), 600) : clip(s.text, 2500);
    out.push({ rank: auto ? Rank.Auto : Rank.Note, at: stampMs(s.at), group: m.id, text: demote(demote(body)) });
  }
  return out;
}

function qaPairs(task: Task): { at: string; q: string; a: string }[] {
  const out: { at: string; q: string; a: string }[] = [];
  const re = /\*\*Q \(([^)]+)\):\*\*\s*([\s\S]*?)\n\s*\*\*A:\*\*\s*([\s\S]*?)(?=\n\s*\*\*Q \(|\n## |$)/g;
  for (const m of plan(task).matchAll(re)) out.push({ at: m[1], q: m[2].trim(), a: m[3].trim() });
  return out;
}

function commitsBetween(cwd: string, fromMs: number, toMs: number): string[] {
  // through git.ts: its timeouts, no prompts, no optional locks
  const out = gitOut(['log', '--all', `--since=${new Date(fromMs).toISOString()}`, `--until=${new Date(toMs).toISOString()}`, '--format=%h %s (@%an)'], cwd);
  return (out ?? '').split('\n').filter(Boolean).slice(0, 40).map((l) => clip(l, 160));
}

/** what the human actually asked, per conversation — where most ideas live; one piece per session */
function promptsBetween(project: string, fromMs: number, toMs: number): Piece[] {
  const out: Piece[] = [];
  try {
    for (const ref of listSessions(project).filter((r) => r.mtime >= fromMs).slice(0, 30)) {
      try {
        const t = parseTranscript(ref);
        const segs = t.segments.filter((s) => within(s.at, fromMs, toMs));
        if (!segs.length) continue;
        const lines = [`- session ${t.sessionId.slice(0, 8)} · ${segs.length} turn(s)`];
        for (const s of segs.slice(0, 8)) {
          const first = s.prompt.split('\n').find((l) => l.trim()) ?? '';
          if (first) lines.push(`  > ${clip(first.trim(), 220)}`);
        }
        const at = Math.max(...segs.map((s) => stampMs(s.at)).filter(Number.isFinite), 0);
        out.push({ rank: Rank.Prompts, at, group: 'prompts', text: lines.join('\n') });
      } catch {
        /* unreadable transcript — skip it */
      }
    }
  } catch {
    /* no transcripts at all */
  }
  return out;
}

const DAY_RULES = [
  'You are consolidating, not logging. Write what this stretch of work MEANT, for an agent or human who was not there.',
  'Shape, each heading only if it has content:',
  '`### What happened` (3-8 bullets, outcomes not activity) · `### Decisions` (what was decided and why) · `### Went wrong` (mistakes, dead ends, surprises — and what caught them) · `### Went well` (what to repeat) · `### Ideas and open threads` (floated but not done, unanswered questions) · `### Lessons` · `### Proposed brief edits`',
  '`### Lessons`: only durable rules a future task should follow, phrased as a rule ("Run X before Y — Z broke when we didn\'t"). They are APPENDED to the brief\'s Lessons section on save — skip any the brief already has. Usually 0-2.',
  '`### Proposed brief edits`: other brief changes that this work made true or false ("Invariants: add …", "Architecture: `foo.ts` no longer …", "Lessons: merge the two lock bullets"). Never applied by you or by dolly — the save prints them and a human decides.',
  'Cite task ids (`h2snm7k7`) and step numbers where a reader should dig. Paths, flags, commands exact. Aim for under 3KB.',
];

const WEEK_RULES = [
  'Roll this week\'s day dreams into one note. Keep what is still TRUE and still matters; drop what was superseded later in the week.',
  'Shape: `### What the week did` · `### Decisions that held` · `### Went wrong` · `### Went well` · `### Still open` · `### Lessons` · `### Proposed brief edits` — Lessons and proposals work as in a day dream.',
  'Under 3KB. Cite task ids.',
];

export interface Material {
  text: string;
  through: string;
  from: string;
  /** tasks with activity in the window */
  tasks: string[];
  /** bytes dropped to fit the cap */
  cut: number;
}

const bytes = (s: string) => Buffer.byteLength(s);

/**
 * Fill up to `cap` BYTES: by rank, and within a rank newest first, skipping
 * what does not fit for something smaller that does. A task's events that do
 * not fit leave a one-line stub so no active task disappears. Laid out by
 * group in the order given, each group's pieces in their own order.
 */
function fill(fixed: number, pieces: Piece[], cap: number): { kept: Map<Piece, string>; left: Piece[]; cut: number } {
  let size = fixed;
  const kept = new Map<Piece, string>();
  const left: Piece[] = [];
  for (const p of [...pieces].sort((a, b) => a.rank - b.rank || b.at - a.at)) {
    const n = bytes(p.text) + 2;
    if (size + n <= cap) {
      kept.set(p, p.text);
      size += n;
    } else if (p.stub && size + bytes(p.stub) + 2 <= cap) {
      kept.set(p, p.stub);
      size += bytes(p.stub) + 2;
      left.push(p);
    } else left.push(p);
  }
  const cut = left.reduce((n, p) => n + bytes(p.text) - bytes(kept.get(p) ?? ''), 0);
  return { kept, left, cut };
}

/** "3 agent notes, 12 auto-logged turns" — what a cut left out, by kind */
function leftOut(left: Piece[]): string {
  const names: Record<number, [string, string]> = {
    [Rank.Events]: ['task\'s events', 'tasks\' events'],
    [Rank.Note]: ['step note', 'step notes'],
    [Rank.Prompts]: ['session of prompts', 'sessions of prompts'],
    [Rank.Commits]: ['commit list', 'commit lists'],
    [Rank.Auto]: ['auto-logged turn', 'auto-logged turns'],
  };
  const count = new Map<number, number>();
  for (const p of left) count.set(p.rank, (count.get(p.rank) ?? 0) + 1);
  return [...count].sort((a, b) => a[0] - b[0]).map(([r, n]) => `${n} ${names[r][n === 1 ? 0 : 1]}`).join(', ');
}

/** everything since the last dream, plus the brief and the rules */
export function dayMaterial(store: Store, opts: { since?: string; now?: number; cap?: number } = {}): Material {
  const now = opts.now ?? Date.now();
  const through = new Date(Math.floor(now / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const last = lastDayDream(store, now);
  let fromMs = opts.since
    ? parseSinceArg(opts.since, now)
    : last
      ? Date.parse(last.through)
      : now - DEFAULT_WINDOW_H * 3_600_000;
  let note = '';
  if (!opts.since && now - fromMs > MAX_WINDOW_D * 86_400_000) {
    fromMs = now - MAX_WINDOW_D * 86_400_000;
    note = `_The last dream is older than ${MAX_WINDOW_D} days; this covers the last ${MAX_WINDOW_D}. Older work: \`--since <date>\`._`;
  }
  const from = new Date(fromMs).toISOString().replace(/\.\d{3}Z$/, 'Z');

  const tasks = store.loadTasks();
  const aliases = aliasMap(store.config);
  const who = (h: string) => aliases.get(h) ?? h;
  const pieces: Piece[] = [];
  const active: string[] = [];
  for (const t of tasks) {
    const p = taskPieces(t, fromMs, now, who);
    if (p.length) {
      active.push(t.meta.id);
      for (const x of p) pieces.push(x);
    }
  }
  // the busiest task first when read
  const lastAt = new Map<string, number>();
  for (const p of pieces) lastAt.set(p.group, Math.max(lastAt.get(p.group) ?? 0, p.at));
  active.sort((a, b) => (lastAt.get(b) ?? 0) - (lastAt.get(a) ?? 0));
  const commits = commitsBetween(store.project, fromMs, now);
  if (commits.length) pieces.push({ rank: Rank.Commits, at: now, group: 'commits', text: commits.map((c) => `- ${c}`).join('\n') });
  const prompts = promptsBetween(store.project, fromMs, now);
  for (const p of prompts) pieces.push(p);

  const brief = projectDigest(store);
  const lessonCount = sectionBullets(`## Lessons\n${readProject(store) ? (getSection(readProject(store), LESSONS) ?? '') : ''}`, LESSONS_HEADING).length;
  const prev = last ? clip(last.body.replace(/^## .*\n(- covers:.*\n)?/, '').trim(), 1500) : '';
  const head = [
    `# Dream · ${from} → ${through}`,
    '',
    `${active.length} task(s) with activity, ${commits.length} commit(s). Write the dream, then save it:`,
    '',
    `\`dolly dream --save --through ${through} --file <dream.md>\` (\`--file -\` reads stdin)`,
    '',
    ...(note ? [note, ''] : []),
    '## Rules',
    '',
    ...DAY_RULES.map((r) => `- ${r}`),
    ...(lessonCount > LESSONS_SOFT_CAP
      ? [`- The brief's Lessons has ${lessonCount} bullets, over ${LESSONS_SOFT_CAP}: add a lesson only if it is new, and under \`### Proposed brief edits\` propose merging or retiring old ones ("Lessons: merge … into one").`]
      : []),
    '',
    '## The project brief now (the one facts file — propose, never rewrite)',
    '',
    brief ? demote(brief) : '_empty — Lessons and proposals start it_',
    ...(prev ? ['', '## The previous dream (carry open threads forward or close them)', '', demote(demote(prev))] : []),
    '',
    '## What happened since',
  ];
  const cap = opts.cap ?? MATERIAL_CAP;
  // every heading and placeholder below is counted before any piece is, and
  // the note saying what was cut: filled again with room for it until it fits
  const frame = ['', '## Commits', '', '_left out to fit_', '', '## What the human asked (first line of each prompt)', '', '_no transcripts found_'];
  const base = bytes([...head, ...frame].join('\n'));
  const noticeOf = (left: Piece[], cut: number) =>
    left.length
      ? `_Cut to ${cap / 1000}KB (${cut} bytes), oldest first: ${leftOut(left)}. \`dolly context <id> -n 0\` has every step body; \`--since <later>\` narrows the window._`
      : '';
  let reserve = 0;
  let filled = fill(base, pieces, cap);
  for (let i = 0; i < 4 && bytes(noticeOf(filled.left, filled.cut)) + 2 > reserve; i++) {
    reserve = bytes(noticeOf(filled.left, filled.cut)) + 2;
    filled = fill(base + reserve, pieces, cap);
  }
  const { kept, left, cut } = filled;
  const body: string[] = [];
  for (const id of active) for (const p of pieces) if (p.group === id && kept.has(p)) body.push('', kept.get(p)!);
  if (!active.length) body.push('', '_No task activity in this window._');
  const commitText = pieces.filter((p) => p.group === 'commits' && kept.has(p)).map((p) => kept.get(p)!);
  const promptText = pieces.filter((p) => p.group === 'prompts' && kept.has(p)).map((p) => kept.get(p)!);
  const lines = [
    ...head,
    ...body,
    '',
    '## Commits',
    '',
    ...(commitText.length ? commitText : [commits.length ? '_left out to fit_' : '_none_']),
    '',
    '## What the human asked (first line of each prompt)',
    '',
    ...(promptText.length ? promptText : [prompts.length ? '_left out to fit_' : '_no transcripts found_']),
  ];
  if (left.length) lines.push('', noticeOf(left, cut));
  return { text: lines.join('\n'), through, from, tasks: active, cut };
}

/** the week a weekly dream should cover by default: the last finished one with day dreams but no week file */
export function dueWeek(store: Store, now = Date.now()): string | null {
  const thisWeek = isoWeek(localDay(now));
  const dreams = listDreams(store);
  const rolled = new Set(dreams.filter((d) => d.kind === 'week').map((d) => d.period));
  const weeks = [...new Set(dreams.filter((d) => d.kind === 'day').map((d) => isoWeek(d.period)))].sort();
  return weeks.filter((w) => w < thisWeek && !rolled.has(w)).pop() ?? null;
}

export function weekMaterial(store: Store, week: string, opts: { now?: number } = {}): Material {
  if (!WEEK.test(week)) throw new Error(`a week looks like 2026-W47, not "${week}"`);
  const now = opts.now ?? Date.now();
  const through = new Date(Math.floor(now / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const days = listDreams(store).filter((d) => d.kind === 'day' && isoWeek(d.period) === week);
  if (!days.length) throw new Error(`no day dreams in ${week} — nothing to roll up`);
  const head = [
    `# Week dream · ${week}`,
    '',
    `${days.length} day dream(s). Write the week, then save it:`,
    '',
    `\`dolly dream --week ${week} --save --through ${through} --file <week.md>\``,
    '',
    '## Rules',
    '',
    ...WEEK_RULES.map((r) => `- ${r}`),
    '',
    '## The project brief now',
    '',
    demote(projectDigest(store)) || '_empty_',
    '',
    '## The day dreams',
  ];
  const text = [...head, ...days.flatMap((d) => ['', demote(d.body)])].join('\n');
  return { text, through, from: days[0].from, tasks: [], cut: 0 };
}

/* --------------------------------- saving -------------------------------- */

export interface Saved {
  file: string;
  period: string;
  /** lessons appended to the brief */
  lessons: string[];
  /** bullets in the brief's Lessons after the save */
  lessonsTotal: number;
  proposals: string[];
}

function fileHeader(period: string): string {
  return `<!-- dolly dreams · ${period} · append-only, newest at the bottom -->\n# Dreams · ${period}\n`;
}

/**
 * Append the dream, then append its Lessons to the brief — and nothing else.
 * `through` is required: re-planning the window at save time would claim
 * events logged after the material was printed, which the prose never saw.
 */
export function saveDream(store: Store, prose: string, opts: { through: string; week?: string; now?: number }): Saved {
  const now = opts.now ?? Date.now();
  const body = forStore(store, prose.trim());
  if (!body) throw new Error('refusing to save an empty dream');
  const throughMs = Date.parse(opts.through ?? '');
  if (!opts.through || !Number.isFinite(throughMs)) {
    throw new Error('saving a dream needs --through: the stamp the material printed in its save command');
  }
  const through = new Date(throughMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  // a future stamp would claim time that has not happened — and once saved,
  // every dream before it in real time was refused as "already covered"
  if (throughMs > now + FUTURE_SLACK_MS) {
    throw new Error(`--through ${through} is in the future — copy the stamp the material printed (\`dolly dream\` prints a fresh one)`);
  }
  let period: string;
  let from: string;
  if (opts.week) {
    if (!WEEK.test(opts.week)) throw new Error(`a week looks like 2026-W47, not "${opts.week}"`);
    period = opts.week;
    from = listDreams(store).find((d) => d.kind === 'day' && isoWeek(d.period) === period)?.from ?? '';
  } else {
    const last = lastDayDream(store, now);
    if (last && Date.parse(last.through) >= throughMs) {
      throw new Error(`a dream saved at ${last.through} already covers up to ${through} — print fresh material with \`dolly dream\``);
    }
    period = localDay(throughMs);
    from = last?.through ?? new Date(throughMs - DEFAULT_WINDOW_H * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  const file = path.join(dreamsDir(store), `${period}.md`);
  const block = [
    // the file's day is a local one, so its time is too, with the offset that makes it exact
    `## ${opts.week ? 'Week' : 'Dream'} · ${opts.week ? period : `${period} ${localClock(throughMs)}`} · @${store.user}`,
    `- covers: ${from || '?'} → ${through}`,
    '',
    // the dream's own headings sit under the block's `##`: lift `#`/`##` to `###`, leave deeper ones be
    body.replace(/^#{1,2} /gm, '### '),
  ].join('\n');
  const src = exists(file) ? readTextOr(file) : fileHeader(period);
  writeText(file, appendBlock(src, `dream ${through}`, block), { durable: true });

  const { added, total } = appendLessons(store, sectionBullets(body, LESSONS_HEADING));
  return { file, period, lessons: added, lessonsTotal: total, proposals: sectionBullets(body, PROPOSALS_HEADING) };
}

/** `09:43+01:00`: an instant's local wall-clock time and the offset that pins it */
export function localClock(ms: number): string {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const sign = off < 0 ? '-' : '+';
  return `${pad(d.getHours())}:${pad(d.getMinutes())}${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

/** a lesson's words for comparison: lowercase, no function words, crude stems */
function lessonWords(s: string): Set<string> {
  const STOPWORDS = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'then', 'not', 'are', 'was', 'were', 'but', 'its', 'has', 'have', 'had', 'you', 'your', 'our', 'any', 'all', 'one']);
  const out = new Set<string>();
  for (const w of s.toLowerCase().replace(/`[^`]*`/g, (m) => m.replace(/[^a-z0-9]+/g, '')).split(/[^a-z0-9]+/)) {
    if (w.length < 3 || STOPWORDS.has(w)) continue;
    out.add(w.replace(/(ing|ed|es|s|e)$/, ''));
  }
  return out;
}

/**
 * The same lesson again, reworded a little: most of the words of the shorter
 * one are in the longer. Exact matches only let "Run tests under a throwaway
 * HOME" and "Run the tests under a throwaway home." both in.
 */
function sameLesson(a: Set<string>, b: Set<string>): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (!small.size) return false;
  let common = 0;
  for (const w of small) if (large.has(w)) common++;
  const union = a.size + b.size - common;
  return common / union >= 0.7 || (small.size >= 4 && common / small.size >= 0.9);
}

/** append lessons the brief does not already state; returns the ones added and the section's new size */
function appendLessons(store: Store, lessons: string[]): { added: string[]; total: number } {
  const src = readProject(store);
  const current = (src ? getSection(src, LESSONS) : null) ?? '';
  const have = sectionBullets(`## ${LESSONS}\n${current}`, LESSONS_HEADING).map(lessonWords);
  const added: string[] = [];
  for (const l of lessons) {
    const words = lessonWords(l);
    if (have.some((h) => sameLesson(h, words))) continue;
    have.push(words);
    added.push(l);
  }
  if (!added.length) return { added, total: have.length };
  const kept = current
    .split('\n')
    .filter((l) => l.trim() && !/^_TBD_$/.test(l.trim()));
  setProjectSection(store, LESSONS, [...kept, ...added.map((l) => `- ${l}`)].join('\n'));
  return { added, total: have.length };
}

/* ------------------------------- the nudge ------------------------------- */

/**
 * The ONE session-start line about dreams, or '' when there is nothing worth
 * a line. Due = work happened after the last dream, and that dream (or the
 * oldest undreamt work) is more than a day old.
 */
export function dreamLine(store: Store, tasks: Task[], now = Date.now()): string {
  const last = lastDayDream(store, now);
  const lastMs = last ? Date.parse(last.through) : 0;
  let newest = 0;
  let oldestSince = Infinity;
  // session start asks this of every task: from the task cache, not by
  // folding every log. With a last dream only the newest stamp past it
  // matters; without one (lastMs = 0) every stamp counts, so the oldest does.
  const spans = logSpans(store);
  for (const t of tasks) {
    const span = spans.get(t.dir) ?? logSpan(t);
    if (!span) continue;
    const [min, max] = span;
    if (max <= lastMs) continue;
    newest = Math.max(newest, max);
    // only read without a last dream, and then lastMs is 0: a real stamp is past it
    if (!last) oldestSince = Math.min(oldestSince, min > lastMs ? min : oldestStampAfter(t, lastMs));
  }
  const due = newest > 0 && (last ? now - lastMs > 86_400_000 : now - oldestSince > 20 * 3_600_000);
  const week = dueWeek(store, now);
  const nudge = store.config.dream?.nudge !== false;
  const parts: string[] = [];
  if (last) {
    const days = Math.floor((now - lastMs) / 86_400_000);
    const n = sectionBullets(last.body, PROPOSALS_HEADING).length;
    parts.push(`Last dream ${days ? `${days}d ago` : 'today'}${n ? ` (${n} brief edit${n === 1 ? '' : 's'} proposed)` : ''} — \`dolly dream show\`.`);
  }
  if (nudge && (due || week)) {
    const what = [due ? 'undreamt work' : '', week ? `week ${week} not rolled up` : ''].filter(Boolean).join(', ');
    parts.push(`${what[0].toUpperCase()}${what.slice(1)}: at a natural stop, \`/dolly:dream\` (or \`dolly dream${due ? '' : ` --week ${week}`}\` in a subagent).`);
  }
  return parts.join(' ');
}
