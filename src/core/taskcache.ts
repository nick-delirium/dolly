/**
 * A disposable, per-machine cache of what dolly derives from each task's files.
 *
 * Every command used to fold every task's log and check both renderings of
 * every task against it, and run the whole migration scan three times over —
 * `board` at 1k tasks read ~190 MB. The store stays the one source of truth:
 * this is a copy of what was derived from it, in the gitignored
 * `.dolly/.local/cache/`, used for a task only while every file it was derived
 * from still has the size, mtime, ctime and inode it had then.
 *
 * Disposable means deleting it at any moment, a garbled or half-written file,
 * a file from another dolly build, or another process writing it at the same
 * time all give the same output — only slower:
 *  - stat first, read after: a write landing in between leaves a stale key,
 *    never a stale value under a current key;
 *  - an entry whose files changed within RACY_MS of being read is used once
 *    and not kept: a coarse-mtime filesystem cannot tell two writes inside one
 *    tick apart, and a same-size rewrite would otherwise look unchanged;
 *  - time is an input: the fold ignores events stamped too far ahead, so an
 *    entry holds only while the clock stays inside the window it was folded in;
 *  - the file names the build that wrote it; any other build discards it;
 *  - it is replaced whole by rename, never written in place, never under the
 *    store lock, and a write that fails is never an error.
 *
 * What is kept per task: the folded meta (or why the task cannot be read), and
 * named values other modules derive from the same files (`derived`): files a
 * task touched, its latest outcome, the migration probe, the mention index. The
 * body is not kept — 17 MB at 5k tasks — it is folded when something asks.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listDirs, listFiles, readTextOr } from './fsx.js';
import { localDir } from './lock.js';
import { VERSION } from './pkg.js';
import { oneShotRun, runMemo } from './run.js';
import { TASKS, readTaskDir, readTaskDirAt, type BrokenTask, type Store } from './store.js';
import type { Task, TaskMeta } from './types.js';
import { metaProblem } from './validate.js';

/** bump when an entry's shape or meaning changes */
export const CACHE_FORMAT = 1;
const CACHE_FILE = 'tasks.json';
/** a file changed this recently is not trusted to look different after its next change */
const RACY_MS = 3000;

/**
 * Every file a task's derived values are read from. `context` is the
 * directory itself: its mtime moves when an entry (spec.vN.md, steps.jsonl)
 * appears or goes. A pre-0.2 `context/steps/` directory makes a task
 * uncacheable — its bodies live in files this list does not name.
 */
const DEPS = [
  'log.jsonl',
  'task.md',
  'context',
  'context/steps.jsonl',
  'context/steps.md',
  'context/steps.compacted.md',
  'context/spec.md',
  'context/plan.md',
  'context/steps',
];

interface Entry {
  /** fingerprint of DEPS when this was derived */
  k: string;
  /** the clock window the fold holds in; absent = unbounded */
  from?: number;
  until?: number;
  meta?: TaskMeta;
  /** no task here: no log.jsonl and no task.md */
  none?: 1;
  /** why the task cannot be read */
  broken?: string;
  /** named values derived from the same files */
  d?: Record<string, unknown>;
}

interface CacheFile {
  format: number;
  build: string;
  root: string;
  entries: Record<string, Entry>;
}

/** one task dir in this process: its entry, and the body if it was folded here */
interface Live {
  name: string;
  dir: string;
  rel: string;
  entry: Entry;
  /** whether the entry may be written to disk (not racy, not legacy) */
  keep: boolean;
  body?: string;
}

interface Scan {
  live: Live[];
}

export function cacheDir(root: string): string {
  return path.join(localDir(root), 'cache');
}

function cacheFile(root: string): string {
  return path.join(cacheDir(root), CACHE_FILE);
}

/** DOLLY_NO_CACHE=1: derive everything from the files, keep nothing */
function disabled(): boolean {
  return /^(1|true|yes)$/i.test(process.env.DOLLY_NO_CACHE?.trim() ?? '');
}

let buildCache: string | null = null;

/**
 * Which dolly wrote a cache: the version plus the size and mtime of every
 * module that decides what goes into it. A rebuilt dolly with the same
 * version number still discards what an older build derived.
 */
function buildId(): string {
  if (buildCache) return buildCache;
  const core = path.dirname(fileURLToPath(import.meta.url));
  const files = [...listFiles(core).filter((f) => f.endsWith('.js')).map((f) => path.join(core, f)), path.join(core, '..', 'migrate.js')];
  const h = crypto.createHash('sha1').update(`${CACHE_FORMAT}|${VERSION}`);
  for (const f of files) {
    try {
      const st = fs.statSync(f);
      h.update(`|${path.basename(f)}:${st.size}:${st.mtimeMs}`);
    } catch {
      h.update(`|${path.basename(f)}:-`);
    }
  }
  buildCache = h.digest('hex').slice(0, 16);
  return buildCache;
}

interface Loaded {
  file: CacheFile;
  dirty: boolean;
}

/** one in-memory copy per store per process; entries are re-validated on every scan */
const loaded = new Map<string, Loaded>();

function load(root: string): Loaded {
  const have = loaded.get(root);
  if (have) return have;
  const empty = (): CacheFile => ({ format: CACHE_FORMAT, build: buildId(), root, entries: {} });
  let file = empty();
  if (!disabled()) {
    try {
      const raw = JSON.parse(fs.readFileSync(cacheFile(root), 'utf8')) as Partial<CacheFile>;
      if (
        raw &&
        raw.format === CACHE_FORMAT &&
        raw.build === buildId() &&
        raw.root === root &&
        raw.entries &&
        typeof raw.entries === 'object' &&
        !Array.isArray(raw.entries)
      ) {
        file = empty();
        for (const [name, e] of Object.entries(raw.entries)) if (usable(e)) file.entries[name] = e;
      }
    } catch {
      /* missing, half-written, garbled: start empty */
    }
  }
  const l = { file, dirty: false };
  loaded.set(root, l);
  return l;
}

/**
 * Only into a `.local/` git ignores: a store an older dolly set up may not
 * list it yet (the v4 migration adds it), and a cache must never show up as
 * a change to commit.
 */
function mayPersist(root: string): boolean {
  if (disabled()) return false;
  return readTextOr(path.join(root, '.gitignore'))
    .split('\n')
    .some((l) => ['.local/', '.local', '/.local/', '/.local'].includes(l.trim()));
}

const flushAtExit = new Set<string>();

/**
 * Save the cache. In a CLI run, once, as the command exits — a command that
 * derives three kinds of value would otherwise rewrite the whole file three
 * times. A library caller (the MCP server) saves right away.
 */
function flushSoon(root: string): void {
  if (!oneShotRun()) return flush(root);
  if (flushAtExit.has(root)) return;
  flushAtExit.add(root);
  process.once('exit', () => flush(root));
}

function flush(root: string): void {
  flushAtExit.delete(root);
  const l = loaded.get(root);
  if (!l?.dirty) return;
  // not saved, so still owed: a later flush may be allowed to write it
  if (!mayPersist(root)) return;
  l.dirty = false;
  const out: CacheFile = { format: CACHE_FORMAT, build: buildId(), root, entries: l.file.entries };
  const file = cacheFile(root);
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    // not fsx.writeText: that counts as a write to the store, and would make
    // every reader of this command re-scan after the cache was saved
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(out));
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* nothing to clean */
    }
  }
}

/** stat every dependency; `keep` is false when the entry must not outlive this command */
function fingerprint(dir: string, now: number): { k: string; keep: boolean } {
  let k = '';
  let newest = 0;
  let keep = true;
  for (const rel of DEPS) {
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(path.join(dir, rel), { throwIfNoEntry: false });
    } catch {
      // unreadable (permissions): never cached, always derived
      keep = false;
      k += '?|';
      continue;
    }
    if (!st) {
      k += '-|';
      continue;
    }
    if (rel === 'context/steps') keep = false;
    k += `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}|`;
    newest = Math.max(newest, st.mtimeMs, st.ctimeMs);
  }
  if (now - newest < RACY_MS) keep = false;
  return { k: digest(k), keep };
}

/** the fingerprint, short: ~350 bytes a task was a third of the cache file */
const digest: (s: string) => string =
  typeof (crypto as { hash?: unknown }).hash === 'function'
    ? (s) => (crypto as unknown as { hash: (alg: string, data: string, enc: string) => string }).hash('sha1', s, 'base64url')
    : (s) => crypto.createHash('sha1').update(s).digest('base64url');

function inWindow(e: Entry, now: number): boolean {
  return (e.from === undefined || now >= e.from) && (e.until === undefined || now < e.until);
}

/** a cached entry is only data: one that does not have the shape dolly writes is re-derived */
function usable(e: unknown): e is Entry {
  if (!e || typeof e !== 'object') return false;
  const x = e as Entry;
  if (typeof x.k !== 'string') return false;
  if (x.d !== undefined && (typeof x.d !== 'object' || x.d === null || Array.isArray(x.d))) return false;
  if (x.from !== undefined && typeof x.from !== 'number') return false;
  if (x.until !== undefined && typeof x.until !== 'number') return false;
  if (x.none === 1) return true;
  if (typeof x.broken === 'string') return true;
  return metaProblem(x.meta) === null;
}

function derive(dir: string, rel: string, k: string, now: number): { entry: Entry; body?: string } {
  const entry: Entry = { k };
  try {
    const r = readTaskDirAt(dir, rel, now);
    if (Number.isFinite(r.from)) entry.from = r.from;
    if (Number.isFinite(r.until)) entry.until = r.until;
    if (!r.task) {
      entry.none = 1;
      return { entry };
    }
    entry.meta = r.task.meta;
    return { entry, body: r.task.body };
  } catch (err) {
    entry.broken = err instanceof Error ? err.message : String(err);
    return { entry };
  }
}

function scanUncached(store: Store): Scan {
  const root = store.root;
  const now = Date.now();
  const l = load(root);
  const tasksDir = path.join(root, TASKS);
  const live: Live[] = [];
  const names = listDirs(tasksDir);
  for (const name of names) {
    const dir = path.join(tasksDir, name);
    const rel = `${TASKS}/${name}`;
    const fp = fingerprint(dir, now);
    const have = l.file.entries[name];
    if (have && have.k === fp.k && inWindow(have, now)) {
      live.push({ name, dir, rel, entry: have, keep: true });
      continue;
    }
    const d = derive(dir, rel, fp.k, now);
    live.push({ name, dir, rel, entry: d.entry, keep: fp.keep, body: d.body });
    // an entry derived while its files were racy is used by this command
    // only — not even this process reuses it later
    if (fp.keep) l.file.entries[name] = d.entry;
    else delete l.file.entries[name];
    l.dirty = true;
  }
  if (Object.keys(l.file.entries).length > names.length || names.some((n) => !(n in l.file.entries))) {
    const present = new Set(names);
    for (const name of Object.keys(l.file.entries)) {
      if (!present.has(name)) {
        delete l.file.entries[name];
        l.dirty = true;
      }
    }
  }
  if (l.dirty) flushSoon(root);
  return { live };
}

function scan(store: Store): Scan {
  return runMemo(`scan\u0000${store.root}`, () => scanUncached(store));
}

function cloneMeta(m: TaskMeta): TaskMeta {
  return { ...m, collaborators: [...m.collaborators], tags: [...m.tags], sessions: [...(m.sessions ?? [])] };
}

/**
 * A task built from its entry. The body is folded the first time something
 * reads it — most commands only look at meta — and stays a plain property for
 * writers to assign.
 */
function taskOf(x: Live): Task {
  const t = { meta: cloneMeta(x.entry.meta!), dir: x.dir, rel: x.rel } as Task;
  let body: string | undefined = x.body;
  Object.defineProperty(t, 'body', {
    enumerable: true,
    configurable: true,
    get(): string {
      if (body === undefined) {
        if (x.body === undefined) {
          const read = readTaskDir(x.dir, x.rel);
          if (!read) throw new Error(`task ${x.rel} disappeared while it was being read`);
          x.body = read.body;
        }
        body = x.body;
      }
      return body;
    },
    set(v: string) {
      body = v;
    },
  });
  return t;
}

/**
 * Every readable task, sorted by id, and the ones that are not with the
 * reason — what `Store.loadTasksReport` returns. Fresh objects on every call:
 * a caller that mutates a task never changes what the next one sees.
 */
export function scanTasks(store: Store): { tasks: Task[]; broken: BrokenTask[] } {
  const s = scan(store);
  const tasks: Task[] = [];
  const broken: BrokenTask[] = [];
  for (const x of s.live) {
    if (x.entry.broken !== undefined) broken.push({ dir: x.dir, rel: x.rel, reason: x.entry.broken });
    else if (x.entry.meta) tasks.push(taskOf(x));
  }
  return { tasks: tasks.sort((a, b) => a.meta.id.localeCompare(b.meta.id)), broken };
}

/**
 * A value derived from one task's files — the same files the cache keys on —
 * for every task dir in the store, keyed by the dir's absolute path. Kept
 * beside the fold and dropped with it; `compute` runs only for tasks that
 * changed, with the task (null when it cannot be read) and its dir. `valid`
 * re-derives a cached value that does not have the expected shape.
 */
export function derived<T>(
  store: Store,
  name: string,
  compute: (dir: string, task: Task | null) => T,
  valid: (v: unknown) => boolean,
): Map<string, T> {
  const s = scan(store);
  const out = new Map<string, T>();
  let changed = false;
  for (const x of s.live) {
    const d = (x.entry.d ??= {});
    let v = d[name];
    if (v === undefined || !valid(v)) {
      v = compute(x.dir, x.entry.meta ? taskOf(x) : null);
      d[name] = v;
      changed = true;
    }
    out.set(x.dir, v as T);
  }
  if (changed) {
    const l = loaded.get(store.root);
    if (l) {
      l.dirty = true;
      flushSoon(store.root);
    }
  }
  return out;
}

/** what is on disk, for `doctor` */
export function cacheStatus(root: string): { file: string; bytes: number; entries: number; current: boolean } | null {
  const file = cacheFile(root);
  let bytes: number;
  try {
    bytes = fs.statSync(file).size;
  } catch {
    return null;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<CacheFile>;
    const current = raw.format === CACHE_FORMAT && raw.build === buildId() && raw.root === root;
    return { file, bytes, entries: raw.entries && typeof raw.entries === 'object' ? Object.keys(raw.entries).length : 0, current };
  } catch {
    return { file, bytes, entries: 0, current: false };
  }
}

/** delete the cache; the next command derives everything again. True when there was one. */
export function clearCache(root: string): boolean {
  loaded.delete(root);
  const dir = cacheDir(root);
  const had = fs.existsSync(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  return had;
}

export const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
