/**
 * Cross-task links, derived — never recorded.
 *
 * dolly already records the files every step touched. That makes it the only
 * thing in the toolchain that can answer "who else has been in this code, and
 * what did they conclude?" — which is exactly what an agent needs before editing
 * a file in a repo with history. Nothing new goes into the store: each task's
 * files and outcome are derived from its record, and the per-machine task
 * cache keeps them only until one of that task's files changes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { byRecency, readTaskDir } from './store.js';
import type { Store } from './store.js';
import { derived, isStrArray } from './taskcache.js';
import type { Task } from './types.js';
import { logSection, normalizeFiles, stepEntries } from './task.js';

/**
 * One parsed entry of the `task.md` log.
 *
 * The log is the complete record — every step, status move and spec bump, with
 * its files. `steps.md` only holds the ones that carried a detail note, so
 * reading files or outcomes from there misses summary-only steps entirely.
 */
export interface LogEntry {
  kind: 'step' | 'status' | 'spec' | 'note';
  at: string;
  user: string;
  text: string;
  files: string[];
  /** the block holding this entry's full context: `0003-alice~k3x9` (`0003-alice` v8, `0003` older) */
  ref?: string;
  /** where that block is rendered: steps.md, or steps.compacted.md once rolled up */
  refFile?: string;
}

const LINE = /^- `([^`]*)`\s*@(\S+?):\s*(.*)$/;

export function parseLog(task: Task): LogEntry[] {
  const out: LogEntry[] = [];
  for (const raw of logSection(task).split('\n')) {
    const m = LINE.exec(raw.trim());
    if (m) {
      const text = m[3].trim();
      out.push({ kind: classify(text), at: m[1], user: m[2], text, files: [] });
      continue;
    }
    // indented trailer belonging to the entry above: `files: …` / `full: …`
    const last = out[out.length - 1];
    if (!last) continue;
    const ref = /full:\s*`?(steps(?:\.compacted)?\.md)#(\d+(?:-[A-Za-z0-9._-]+)?(?:~[0-9a-z]+)?)/.exec(raw);
    if (ref) {
      last.ref = ref[2];
      last.refFile = ref[1];
    }
    const files = /(?:^|·\s*)files:\s*(.+?)(?:\s*·\s*full:|$)/.exec(raw.trim())?.[1];
    if (!files) continue;
    for (const f of files.matchAll(/`([^`]+)`/g)) {
      if (!last.files.includes(f[1])) last.files.push(f[1]);
    }
  }
  return out;
}

function classify(text: string): LogEntry['kind'] {
  if (/^status \S+ → \S+/.test(text)) return 'status';
  if (/^spec → v\d+/.test(text)) return 'spec';
  if (/^(retitled|short spec|criteria)\b/.test(text)) return 'note';
  return 'step';
}

/** every file any log entry recorded — the complete set, not just detailed steps */
export function filesOfTask(task: Task): string[] {
  const out = new Set<string>();
  for (const e of parseLog(task)) for (const f of e.files) out.add(f);
  // a log line names six files then "+N more"; the step's body has them all
  for (const entry of stepEntries(task.dir, { compacted: true })) for (const f of entry.files) out.add(f);
  return [...out].sort();
}

/**
 * What actually happened on a task, most recent first choice. Prefers a real
 * step: a status move or spec bump is the last *line* but tells you nothing
 * about the work, and this is read as "what did they conclude".
 */
export function latestOutcome(task: Task, max = 200): string {
  const entries = parseLog(task);
  const step = [...entries].reverse().find((e) => e.kind === 'step');
  const chosen = step ?? entries[entries.length - 1];
  if (!chosen) return '_no steps yet_';
  const text = chosen.text;
  const clipped = text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
  // say so when the newest thing is not a step, rather than implying it is
  return step ? clipped : `(no step logged yet) ${clipped}`;
}

export interface RelatedTask {
  task: Task;
  /** files this task and the subject both touched, rarest first */
  shared: string[];
  outcome: string;
  /** how strongly it relates: rare shared files count for more than hub files */
  score: number;
  /** every shared file is one most tasks touch — overlap, not a relationship */
  hubOnly: boolean;
}

/**
 * A file touched by more than this share of tasks says nothing about any one
 * of them. A quarter was too low: at 32 tasks it made 17 files hubs —
 * modules a handful of related tasks share (recall.ts, migrate.ts), exactly
 * the overlap a task's context should show. The idf weighting already ranks
 * them below rarer files; this only decides what is dropped outright.
 */
const HUB_SHARE = 0.4;

/**
 * Tasks that touched any of `files`, strongest relation first. Sharing a file
 * that a third of all tasks touched (cli.ts, task.ts) is near-meaningless;
 * sharing one only two tasks ever touched is the signal. So each shared file
 * weighs its inverse document frequency, and a task that touched dozens of
 * files is damped — it overlaps everything. `excludeId` keeps a task from
 * being reported as related to itself.
 */
/** every task's files and latest outcome, each derived only when the task's files change */
function taskFacts(store: Store): { files: Map<string, string[]>; outcome: Map<string, string> } {
  return {
    files: derived(store, 'files', (_dir, task) => (task ? filesOfTask(task) : []), isStrArray),
    outcome: derived(store, 'outcome', (_dir, task) => (task ? latestOutcome(task) : ''), (v) => typeof v === 'string'),
  };
}

/** every path any task recorded — what a typed path is matched against */
export function recordedFiles(store: Store): Set<string> {
  const facts = taskFacts(store);
  const out = new Set<string>();
  for (const task of store.loadTasks()) for (const f of facts.files.get(task.dir) ?? filesOfTask(task)) out.add(f);
  return out;
}

/**
 * Recorded paths that are not in the project any more — renamed or deleted
 * since a step named them. History, not damage: nothing to fix, but `why`
 * reaches them only through the new name's git renames. One info line for
 * `dolly doctor`, a count and a pointer, never one finding per file. Read
 * past the task cache: doctor writes nothing, and the cache saves itself on
 * the way out.
 */
export function recordedFilesGone(store: Store): { severity: 'info'; code: string; file: string; message: string }[] {
  const recorded = new Set<string>();
  for (const d of store.taskDirs()) {
    let task: Task | null = null;
    try {
      task = readTaskDir(d.dir, d.rel);
    } catch {
      continue; // an unreadable task is the store scan's to report
    }
    if (task) for (const f of filesOfTask(task)) recorded.add(f);
  }
  const gone = [...recorded].filter((f) => !f.startsWith('~') && !path.isAbsolute(f) && !fs.existsSync(path.join(store.project, f))).sort();
  if (!gone.length) return [];
  const shown = gone.slice(0, 3).join(', ');
  return [
    {
      severity: 'info',
      code: 'files-gone',
      file: 'tasks',
      message: `${gone.length} file path(s) steps recorded are no longer in the project (renamed or deleted), e.g. ${shown}${gone.length > 3 ? ', …' : ''} — history, not damage; \`dolly why <new path>\` follows git renames back to them`,
    },
  ];
}

export function relatedByFiles(store: Store, files: string[], excludeId?: string): RelatedTask[] {
  const wanted = new Set(normalizeFiles(store.project, files));
  if (!wanted.size) return [];
  const facts = taskFacts(store);
  const all = store.loadTasks().map((task) => ({ task, files: facts.files.get(task.dir) ?? filesOfTask(task) }));
  const withFiles = all.filter((x) => x.files.length).length || 1;
  const df = new Map<string, number>();
  for (const x of all) for (const f of x.files) df.set(f, (df.get(f) ?? 0) + 1);
  const idf = (f: string) => Math.log(1 + withFiles / (df.get(f) ?? 1));
  // with a handful of tasks every file is "common"; hubs only exist at scale
  const isHub = (f: string) => withFiles >= 8 && (df.get(f) ?? 0) / withFiles > HUB_SHARE;

  const out: RelatedTask[] = [];
  for (const { task, files: theirs } of all) {
    if (task.meta.id === excludeId) continue;
    const shared = theirs.filter((f) => wanted.has(f)).sort((a, b) => idf(b) - idf(a));
    if (!shared.length) continue;
    const damp = 1 / Math.sqrt(Math.max(1, theirs.length / 10));
    const score = shared.reduce((sum, f) => sum + idf(f), 0) * damp;
    out.push({ task, shared, outcome: facts.outcome.get(task.dir) ?? latestOutcome(task), score, hubOnly: shared.every(isHub) });
  }
  return out.sort((a, b) => b.score - a.score || byRecency(a.task, b.task));
}

/** for a task's own context: hub-only overlaps are noise there, not leads */
export function relatedToTask(store: Store, task: Task): RelatedTask[] {
  return relatedByFiles(store, filesOfTask(task), task.meta.id).filter((r) => !r.hubOnly);
}

/* --------------------------- title / spec overlap -------------------------- */

const STOP = new Set([
  'the','a','an','and','or','of','to','for','in','on','with','add','fix','make','use','support',
  'update','new','remove','into','from','that','this','it','is','be','as','at','by','via','when',
]);

function tokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2 && !STOP.has(w)),
  );
}

export interface Overlap {
  task: Task;
  words: string[];
  outcome: string;
}

/**
 * Before a new task is opened, cheap check for one that already covers it.
 * Word overlap only — a hint to make the agent look, not a claim of duplication.
 */
export function overlappingTasks(store: Store, title: string, min = 2): Overlap[] {
  const want = tokens(title);
  if (!want.size) return [];
  const out: Overlap[] = [];
  for (const task of store.loadTasks()) {
    const words = [...tokens(task.meta.title)].filter((w) => want.has(w));
    if (words.length < min) continue;
    out.push({ task, words, outcome: latestOutcome(task, 120) });
  }
  return out.sort((a, b) => b.words.length - a.words.length).slice(0, 5);
}

/* --------------------------------- render --------------------------------- */

/** recently finished work, so a new task knows what just shipped */
export function recentlyFinished(store: Store, limit = 5): Task[] {
  return store
    .loadTasks()
    .filter((t) => t.meta.status === store.config.doneStatus || t.meta.status === store.config.reviewStatus)
    .sort(byRecency)
    .slice(0, limit);
}

export function renderRelated(related: RelatedTask[], limit = 6): string {
  if (!related.length) return '';
  const out: string[] = [];
  for (const r of related.slice(0, limit)) {
    const files = r.shared.slice(0, 4).map((f) => `\`${f}\``).join(', ');
    const more = r.shared.length > 4 ? ` +${r.shared.length - 4} more` : '';
    out.push(
      `- **${r.task.meta.id} ${r.task.meta.title}** (${r.task.meta.status}) — shares ${files}${more}`,
      `  last: ${r.outcome}`,
    );
  }
  if (related.length > limit) out.push(`- _+${related.length - limit} more_`);
  return out.join('\n');
}
