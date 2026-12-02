/**
 * Store-format migration. `dolly reindex` re-derives a task from a
 * conversation; this re-renders tasks that were written by an older dolly so
 * the on-disk layout matches the current one.
 *
 * v1 (0.1.x): context/spec.md + context/spec.vN.md appendices,
 *             context/steps/NNNN.md per step
 * v2 (0.2.x): context/spec.md holding current spec + superseded versions,
 *             context/steps.md holding every step entry
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { exists, ensureDir, isDir, listDirs, listFiles, move, readJson, readJsonForUpdate, readTextOr, rmrf, writeJson, writeText } from './core/fsx.js';
import { appendBlock } from './core/md.js';
import {
  LEGACY_STORE_DIRNAME,
  LOCAL_CONFIG,
  STORE_DIRNAME,
  Store,
  newHashId,
  missingIgnores,
  readTaskDir,
  sharedUserLeak,
  stampVersion,
  storeVersion,
} from './core/store.js';
import { contextDir, readSpecDoc, saveTask, specFile, stepsFile, taskFile } from './core/task.js';
import { appendEvent, hasEventLog, headerLine, renderFromLog } from './core/log.js';
import { localDir, withStoreLockOr } from './core/lock.js';
import { lockWait, runMemo } from './core/run.js';
import { derived } from './core/taskcache.js';
import { countSections, parseFrontmatter, sectionNames, setBlock } from './core/md.js';
import { renderingState, repairRenderings } from './core/renderings.js';
import { stepsRecovery } from './core/recover.js';
import {
  compactedMdFile,
  hasStepLog,
  legacyRecords,
  type StepRecord,
  parseStepsFile,
  renderCompactedMd,
  renderStepsMd,
  stepLogFile,
  stepsMdFile,
  viewOf,
} from './core/steplog.js';
import { REQUIRED_ATTRIBUTES, missingAttributes } from './core/store.js';
import { STORE_VERSION, type Task } from './core/types.js';
import { stepRecordProblem } from './core/validate.js';

export interface MigrateAction {
  kind: 'steps' | 'spec' | 'store-rename' | 'markers' | 'config-split' | 'chain' | 'held';
  task: string;
  detail: string;
  /** a migration's title line in the report, not a change of its own */
  header?: boolean;
}

/**
 * Rewrite the block markers the project was renamed out of.
 *
 * These are *parsed*, not decorative: `getBlock`, `listBlocks` and `removeBlock`
 * all match the literal prefix. Renaming the code without rewriting existing
 * files would leave every step entry and spec block invisible — the log would
 * still list steps while their full context silently vanished.
 *
 * Only markers are touched. Prose that happens to mention the old name is left
 * exactly as written, because it is a record of what someone actually said.
 */
/**
 * Only markers dolly itself writes, and only at the start of a line — which is
 * how dolly writes them. Two failure modes this avoids:
 *
 *  - falsifying prose: a step note discussing `<!-- dollie:header -->` inline is
 *    a record of what someone wrote about the OLD name; rewriting it changes
 *    the meaning of their sentence
 *  - promoting text into structure: an unanchored rewrite could turn a quoted
 *    marker into a live one, fragmenting the file it was migrating
 */
const KNOWN_MARKER = String.raw`(?::(?:header|instructions|spec-current|spec-history|step\s+\S+?)|\s+(?:spec|steps|plan))`;
const LEGACY_MARKER = new RegExp(String.raw`^(<!--\s*/?\s*)dollie(${KNOWN_MARKER})`, 'gm');
const HAS_LEGACY_MARKER = new RegExp(String.raw`^<!--\s*/?\s*dollie(${KNOWN_MARKER})`, 'm');

export function rewriteMarkers(text: string): string {
  return text.replace(LEGACY_MARKER, '$1dolly$2');
}

export function hasLegacyMarkers(text: string): boolean {
  return HAS_LEGACY_MARKER.test(text);
}

export interface MigrateReport {
  dryRun: boolean;
  actions: MigrateAction[];
}

function legacyStepsDir(dir: string): string {
  return path.join(contextDir(dir), 'steps');
}

function legacySpecFiles(dir: string): string[] {
  return listFiles(contextDir(dir))
    .filter((f) => /^spec\.v\d+\.md$/.test(f))
    .sort((a, b) => version(a) - version(b));
}

function version(f: string): number {
  return Number(/^spec\.v(\d+)\.md$/.exec(f)?.[1] ?? 0);
}

function stripComments(text: string): string {
  return text.replace(/^(<!--[\s\S]*?-->\s*)+/, '').trim();
}

/**
 * Move a pre-rename `.dollie/` store to `.dolly/` and rewrite its markers.
 * Returns the store to keep working with — the caller's `store` points at a
 * directory that no longer exists once this has run.
 */
function renameStore(store: Store, dryRun: boolean, actions: MigrateAction[]): Store {
  if (!store.legacy) return store;
  const dest = path.join(path.dirname(store.root), STORE_DIRNAME);
  if (exists(dest)) {
    throw new Error(
      `both ${store.root} and ${dest} exist — merge them by hand, dolly will not guess which wins`,
    );
  }
  actions.push({
    kind: 'store-rename',
    task: '(store)',
    detail: `${path.basename(store.root)}/ → ${STORE_DIRNAME}/`,
  });
  if (dryRun) return store;
  move(store.root, dest);
  return new Store({ root: dest, kind: 'found', project: store.project });
}

/** rewrite markers in every file dolly parses */
function migrateMarkers(store: Store, dryRun: boolean, actions: MigrateAction[]): void {
  for (const task of store.loadTasks()) {
    const files = [
      path.join(task.dir, 'task.md'),
      specFile(task.dir),
      stepsFile(task.dir),
      path.join(contextDir(task.dir), 'plan.md'),
    ];
    const stale = files.filter((f) => hasLegacyMarkers(readTextOr(f)));
    if (!stale.length) continue;
    actions.push({
      kind: 'markers',
      task: `${task.meta.id} ${task.meta.slug}`,
      detail: `renamed markers in ${stale.length} file(s)`,
    });
    if (dryRun) continue;
    for (const f of stale) writeText(f, rewriteMarkers(readTextOr(f)));
  }
}

/**
 * A `user` in the shared config stamps every teammate's steps with one handle.
 * Move it to the gitignored local config, where identity belongs.
 */
function splitIdentity(store: Store, dryRun: boolean, actions: MigrateAction[]): void {
  const leaked = sharedUserLeak(store.root);
  if (!leaked) return;
  actions.push({
    kind: 'config-split',
    task: '(store)',
    detail: `user "${leaked}" moved out of the shared config.json into ${LOCAL_CONFIG} (gitignored) — it was attributing every teammate's steps to one handle`,
  });
  if (dryRun) return;
  const shared = readJsonForUpdate<Record<string, unknown>>(store.configPath, {});
  delete shared.user;
  writeJson(store.configPath, shared);
  const local = readJsonForUpdate<Record<string, unknown>>(store.localConfigPath, {});
  if (!local.user) store.saveLocal({ user: leaked });
}

/**
 * One hop of the upgrade chain.
 *
 * `detect` returns a human description of what it would do, or null when there
 * is nothing to do — so every migration stays idempotent and `--dry-run` is
 * honest. `safe` means lossless and fine to apply unattended: it may add files
 * or rewrite dolly-owned scaffolding, but it must never move a directory, delete
 * anything, or parse prose.
 */
interface Migration {
  /** store version once this has run */
  to: number;
  name: string;
  safe: boolean;
  detect(store: Store): string | null;
  /**
   * May return a replacement Store when the root moved. Must honour `dryRun` by
   * reporting into `actions` without writing — otherwise `--dry-run` shows the
   * chain but none of the per-task detail, which is the part worth reviewing.
   */
  apply(store: Store, actions: MigrateAction[], dryRun: boolean): Store;
}

const MIGRATIONS: Migration[] = [
  {
    to: 2,
    name: 'dollie → dolly: directory and parsed markers',
    safe: false, // moves the store directory and rewrites parsed markers
    detect(store) {
      if (store.legacy) return `${path.basename(store.root)}/ → ${STORE_DIRNAME}/ and rename its markers`;
      const stale = probes(store).filter((p) => p.markers).length;
      return stale ? `rename markers in ${stale} task(s)` : null;
    },
    apply(store, actions, dryRun) {
      const next = renameStore(store, dryRun, actions);
      migrateMarkers(next, dryRun, actions);
      return next;
    },
  },
  {
    to: 3,
    name: 'merged layout: one spec.md with history, one steps.md',
    safe: false, // merges and then deletes the old per-entry files
    detect(store) {
      const n = probes(store).filter((p) => p.layout).length;
      return n ? `merge per-step / per-version files in ${n} task(s)` : null;
    },
    apply(store, actions, dryRun) {
      mergeLegacyLayout(store, dryRun, actions);
      return store;
    },
  },
  {
    to: 4,
    name: 'identity out of the shared config, scaffolding refreshed',
    safe: true, // only writes local.json and dolly's own .gitignore
    detect(store) {
      const leak = sharedUserLeak(store.root);
      const missing = missingIgnores(store.root);
      if (!leak && !missing.length) return null;
      const parts: string[] = [];
      if (leak) parts.push(`move user "${leak}" into ${LOCAL_CONFIG} (gitignored)`);
      if (missing.length) parts.push(`add ${missing.join(', ')} to .gitignore`);
      return parts.join('; ');
    },
    apply(store, actions, dryRun) {
      if (!dryRun) store.init();
      splitIdentity(store, dryRun, actions);
      return store;
    },
  },
  {
    to: 5,
    name: 'housekeeping removed: every task lives in tasks/',
    safe: false, // moves directories
    detect(store) {
      const n = archivedTaskDirs(store).length;
      return n ? `move ${n} archived task(s) back into tasks/` : null;
    },
    apply(store, actions, dryRun) {
      flattenArchives(store, dryRun, actions);
      return store;
    },
  },
  {
    to: 6,
    name: 'sequential ids rewritten to hash ids',
    safe: false, // renames task directories and rewrites id references
    detect(store) {
      const n = store.loadTasks().filter((t) => /^\d+$/.test(t.meta.id)).length;
      return n ? `rewrite ids on ${n} task(s)` : null;
    },
    apply(store, actions, dryRun) {
      hashIds(store, dryRun, actions);
      return store;
    },
  },
  {
    // The bump itself matters as much as the cleanup: v7 is where step bodies
    // can move to steps.compacted.md and tasks carry `digest:`. A v6 dolly
    // would number steps from steps.md alone and drop the frontmatter key.
    to: 7,
    name: 'housekeeping leftovers dropped',
    safe: true, // removes a config key nothing reads and directories holding no files
    detect(store) {
      const parts: string[] = [];
      const keys = deadConfigKeys(store.root);
      if (keys.length) parts.push(`drop ${keys.join(', ')} from config.json`);
      if (emptyArchive(store.root)) parts.push('remove the empty archive/ directory');
      return parts.length ? parts.join('; ') : null;
    },
    apply(store, actions, dryRun) {
      dropHousekeeping(store, dryRun, actions);
      return store;
    },
  },
  {
    // v8: task.md is rendered from log.jsonl and never parsed back. A v7 dolly
    // would keep writing task.md and never the log, so its writes would be
    // lost on the next render — the version gate refuses it.
    to: 8,
    name: 'task.md rendered from an append-only log.jsonl',
    // adds files only: each log starts from task.md verbatim (checked to
    // render byte-identical first), and a task.md is only ever rewritten
    // from its own log
    safe: true,
    detect(store) {
      const parts: string[] = [];
      const all = probes(store);
      const fresh = all.filter((p) => p.log === 'fresh').length;
      const drift = all.filter((p) => p.drift).length;
      if (fresh) parts.push(`start log.jsonl for ${fresh} task(s)`);
      if (drift) parts.push(`bring ${drift} task(s)' renderings in line with their logs (merged or hand-edited)`);
      if (missingAttributes(store.root).length) parts.push('add .dolly/.gitattributes (union merges for the append-only files)');
      if (memoKey(store.root)) parts.push('drop memo from config.json (dream.nudge replaced it)');
      return parts.length ? parts.join('; ') : null;
    },
    apply(store, actions, dryRun) {
      startLogs(store, dryRun, actions);
      return store;
    },
  },
  {
    // v9: event format v2 — a logical clock orders events, Log lines and
    // criteria ticks are their own ops, the spec version is a max. Nothing on
    // disk changes; the stamp is what stops a v8 dolly (which would fold v2
    // events wrong and write over them) from writing to the store.
    to: 9,
    name: 'events commute: logical clock, line-level log and criteria ops',
    safe: true,
    detect() {
      return null;
    },
    apply(store) {
      return store;
    },
  },
  {
    // v10: step bodies move from steps.md into an append-only steps.jsonl;
    // steps.md and steps.compacted.md become its renderings. Explicit: it
    // rewrites how every step is stored, so a person runs it.
    to: 10,
    name: 'step bodies recorded in steps.jsonl, steps.md rendered from it',
    safe: false,
    detect(store) {
      const ready = probes(store).filter((p) => p.steps === 'ready').length;
      return ready ? `move ${ready} task(s)' steps.md into steps.jsonl (bodies byte for byte; originals backed up in .local/ when the rendering differs)` : null;
    },
    apply(store, actions, dryRun) {
      startStepLogs(store, dryRun, actions);
      return store;
    },
  },
];

/** tasks the v10 migration can take, and those it must leave on steps.md */
function stepLogState(store: Store): { ready: string[]; refused: { dir: string; why: string }[] } {
  const ready: string[] = [];
  const refused: { dir: string; why: string }[] = [];
  for (const dir of listDirs(store.tasksDir).map((d) => path.join(store.tasksDir, d))) {
    if (hasStepLog(dir) || (!exists(taskFile(dir)) && !hasEventLog(dir))) continue;
    const plan = stepImport(dir, '');
    if ('refused' in plan) refused.push({ dir, why: plan.refused });
    else ready.push(dir);
  }
  return { ready, refused };
}

interface StepImport {
  records: StepRecord[];
  want: string;
  wantC: string | null;
  before: { steps: string | null; compacted: string | null };
}

/**
 * What importing a task's steps would write, checked: refused with the reason
 * when the files cannot be taken apart, or when the new record would not
 * render every body back byte for byte. Detect and apply run the same check,
 * so a task that would be refused is never counted as pending.
 */
function stepImport(dir: string, created: string): StepImport | { refused: string } {
  if (isDir(path.join(contextDir(dir), 'steps'))) return { refused: 'context/steps/ (the pre-0.2 layout) is still there — the v3 migration merges it first' };
  const r = legacyRecords(dir, created);
  if ('refused' in r) return r;
  // what the readers will accept, checked now: a record they would skip is a body lost
  const unreadable = r.records.map((x) => stepRecordProblem(x)).find(Boolean);
  if (unreadable) return { refused: `a record would not read back: ${unreadable}` };
  const v = viewOf(r.records);
  const want = renderStepsMd(v);
  const wantC = renderCompactedMd(v);
  const before = {
    steps: exists(stepsMdFile(dir)) ? readTextOr(stepsMdFile(dir)) : null,
    compacted: exists(compactedMdFile(dir)) ? readTextOr(compactedMdFile(dir)) : null,
  };
  const why = sameBodies(before, want, wantC);
  return why ? { refused: why } : { records: r.records, want, wantC, before };
}

/**
 * Import each task's steps.md (and steps.compacted.md) into steps.jsonl. A
 * task is taken only if rendering its new record gives back every block body
 * byte for byte; anything a union merge wove together, any text outside a
 * block, is refused with the reason and the task left on steps.md.
 */
function startStepLogs(store: Store, dryRun: boolean, actions: MigrateAction[]): void {
  const { ready, refused } = stepLogState(store);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (const dir of ready) {
    const name = path.basename(dir);
    let created = '';
    try {
      created = readTaskDir(dir, path.relative(store.root, dir))?.meta.created ?? '';
    } catch {
      /* an unreadable task still has its steps imported; the head is dated '' */
    }
    const plan = stepImport(dir, created);
    if ('refused' in plan) {
      actions.push({ kind: 'held', task: name, detail: `left on steps.md: ${plan.refused}` });
      continue;
    }
    const { records, want, wantC, before } = plan;
    const r = { records };
    const blocks = records.filter((x) => x.kind === 'step' || x.kind === 'rollup').length;
    const changed = (before.steps !== null && before.steps !== want) || (before.compacted !== null && before.compacted !== wantC);
    actions.push({
      kind: 'steps',
      task: name,
      detail: `${blocks} block(s) → context/steps.jsonl${changed ? '; steps.md re-rendered (original kept in .local/)' : ''}`,
    });
    if (dryRun) continue;
    if (changed) {
      const backup = path.join(localDir(store.root), 'backup', `v10-${stamp}`, 'tasks', name, 'context');
      for (const [file, text] of [[stepsMdFile(dir), before.steps], [compactedMdFile(dir), before.compacted]] as const) {
        if (text !== null) writeText(path.join(backup, path.basename(file)), text);
      }
    }
    writeText(stepLogFile(dir), r.records.map((x) => JSON.stringify(x)).join('\n') + (r.records.length ? '\n' : ''), { durable: true });
    if (before.steps !== want) writeText(stepsMdFile(dir), want);
    if (wantC !== null && before.compacted !== wantC) writeText(compactedMdFile(dir), wantC);
    // refs to compacted bodies render against the new record
    if (hasEventLog(dir)) {
      const out = renderFromLog(dir);
      if (out !== null && out !== readTextOr(taskFile(dir))) writeText(taskFile(dir), out);
    }
  }
  for (const r of refused) {
    actions.push({ kind: 'held', task: path.basename(r.dir), detail: `left on steps.md, not migrated: ${r.why} — fix it by hand, then run \`dolly migrate\` again` });
  }
}

/**
 * The bodies the renderings would hold, compared with the bodies the files
 * hold now: every block, kind + id + text, byte for byte (a block in both
 * files — a compaction interrupted before v10 — counts once). Null when equal.
 */
function sameBodies(before: { steps: string | null; compacted: string | null }, want: string, wantC: string | null): string | null {
  const key = (b: { kind: string; id: string; text: string }) => `${b.kind} ${b.id}\u0000${b.text}`;
  const set = (...srcs: (string | null)[]) => {
    const out = new Set<string>();
    for (const src of srcs) if (src !== null) for (const b of parseStepsFile(src).blocks) out.add(key(b));
    return out;
  };
  const had = set(before.steps, before.compacted);
  const got = set(want, wantC);
  for (const k of had) if (!got.has(k)) return `the rendering would lose ${k.split('\u0000')[0]}`;
  for (const k of got) if (!had.has(k)) return `the rendering would add ${k.split('\u0000')[0]}`;
  const head = (src: string | null) => (src === null ? null : parseStepsFile(src).preamble);
  if (before.steps !== null && head(before.steps) !== head(want)) return 'the rendering would change the preamble of steps.md';
  return null;
}

/**
 * Tasks without a log that can start one, those that cannot, and tasks whose
 * task.md no longer matches their log. The log starts from the body verbatim,
 * so the only thing a render can lose is frontmatter dolly does not know — a
 * task carrying a custom key, or a section a merge duplicated, is refused and
 * reported instead. A missing key is not a loss: the render fills its default.
 */
interface LogState {
  fresh: string[];
  refused: { dir: string; why: string }[];
  drift: string[];
  /** renderings holding text their record does not: reported, never pending */
  held: string[];
}

/**
 * What the migration scan needs to know about one task. Derived once per
 * change of the task's files and kept in the task cache (core/taskcache.ts):
 * the scan used to read every task's files three times on every command. The
 * migrations' `apply` side does not use it — it re-reads everything under the
 * lock, as it always did.
 */
interface Probe {
  /** v2: a parsed marker still carries the old name */
  markers: boolean;
  /** v3: per-step or per-version files of the pre-0.2 layout */
  layout: boolean;
  /** v8: reads from log.jsonl, can start one, cannot (refused), or has no task.md either */
  log: 'logged' | 'fresh' | 'refused' | 'none';
  /** a rendering lags its record: re-rendered or imported without a person */
  drift: boolean;
  /** a rendering holds text its record does not: reported, never pending */
  held: boolean;
  /** v10: whether steps.md can move into steps.jsonl now */
  steps: 'skip' | 'ready' | 'refused';
}

function probeTask(dir: string, task: Task | null): Probe {
  const p: Probe = { markers: false, layout: false, log: 'none', drift: false, held: false, steps: 'skip' };
  // v2 and v3 only ever counted tasks that read
  if (task) {
    p.markers = markerFiles(task).some((f) => hasLegacyMarkers(readTextOr(f)));
    p.layout = isDir(legacyStepsDir(dir)) || legacySpecFiles(dir).length > 0;
  }
  const logged = hasEventLog(dir);
  if (logged) {
    p.log = 'logged';
    try {
      const st = renderingState(dir);
      p.drift = st.actionable;
      p.held = st.held;
    } catch {
      /* one damaged task never stops the scan; `doctor` (storeProblems) names it */
    }
  } else if (exists(taskFile(dir))) {
    p.log = cannotStartLog(dir) ? 'refused' : 'fresh';
  }
  if (!hasStepLog(dir) && (exists(taskFile(dir)) || logged)) {
    p.steps = 'refused' in stepImport(dir, '') ? 'refused' : 'ready';
  }
  return p;
}

const LOGS = ['logged', 'fresh', 'refused', 'none'];
const STEPS = ['skip', 'ready', 'refused'];

function isProbe(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  const p = v as Probe;
  return (
    typeof p.markers === 'boolean' &&
    typeof p.layout === 'boolean' &&
    typeof p.drift === 'boolean' &&
    typeof p.held === 'boolean' &&
    LOGS.includes(p.log) &&
    STEPS.includes(p.steps)
  );
}

/** every task dir's probe, through the cache */
function probes(store: Store): (Probe & { dir: string })[] {
  return runMemo(`probes\u0000${store.root}`, () => [...derived(store, 'migration', probeTask, isProbe)].map(([dir, p]) => ({ ...p, dir })));
}

function logState(store: Store): LogState {
  const out: LogState = { fresh: [], refused: [], drift: [], held: [] };
  for (const dir of listDirs(store.tasksDir).map((d) => path.join(store.tasksDir, d))) {
    const file = taskFile(dir);
    // a deleted task.md is drift too: the log is the record, task.md its rendering
    if (hasEventLog(dir)) {
      // only what can be done without a person counts as pending: a rendering
      // that holds text its record lacks is reported, and would otherwise keep
      // the store from ever being stamped
      try {
        const st = renderingState(dir);
        if (st.actionable) out.drift.push(dir);
        if (st.held) out.held.push(dir);
      } catch {
        /* one damaged task never stops the scan; `doctor` (storeProblems) names it */
      }
      continue;
    }
    if (!exists(file)) continue;
    const why = cannotStartLog(dir);
    if (why) out.refused.push({ dir, why });
    else out.fresh.push(dir);
  }
  return out;
}

/**
 * Tasks whose task.md or steps.md holds text their record does not (a merge
 * from a branch on an older dolly, a hand edit) — what each one holds. Every
 * command says so; nothing renders over it.
 */
export function heldRenderings(store: Store): MigrateAction[] {
  const out: MigrateAction[] = [];
  for (const { dir } of probes(store).filter((p) => p.held)) {
    for (const h of repairRenderings(dir, store.user, true).held) {
      out.push({ kind: 'held', task: path.basename(dir), detail: h.replace(/^[^:]*: /, '') });
    }
  }
  return out;
}

/** each held message once: a task both repaired and still held was reported by both */
function onceEach(actions: MigrateAction[]): MigrateAction[] {
  return actions.filter((a, i) => a.kind !== 'held' || actions.findIndex((b) => b.kind === 'held' && b.task === a.task && b.detail === a.detail) === i);
}

/**
 * Held tasks whose steps rendering git can account for (core/recover.ts):
 * found here, read-only, and recovered under the lock. Only tasks already
 * held are looked at, so a healthy store never calls git for this; and a
 * task that could not be recovered is not looked up again until one of its
 * steps files changes (`.local/recover.json`) — `dolly doctor --fix` and
 * `dolly migrate` always try.
 */
function recoverable(store: Store, remember = true): string[] {
  const held = probes(store).filter((p) => p.held);
  if (!held.length) return [];
  if (!remember) return held.filter((p) => safeRecovery(p.dir)).map((p) => p.dir);
  const file = path.join(localDir(store.root), 'recover.json');
  const tried = readJson<Record<string, string>>(file, {});
  const kept: Record<string, string> = {};
  const out: string[] = [];
  for (const { dir } of held) {
    const name = path.basename(dir);
    const h = crypto.createHash('sha1');
    for (const f of [stepsMdFile(dir), compactedMdFile(dir), stepLogFile(dir)]) h.update(readTextOr(f)).update('\u0000');
    const key = h.digest('base64url');
    if (tried[name] === key) {
      kept[name] = key;
      continue;
    }
    if (safeRecovery(dir)) out.push(dir);
    else kept[name] = key;
  }
  if (JSON.stringify(kept) !== JSON.stringify(tried)) {
    try {
      writeJson(file, kept, { aside: true });
    } catch {
      /* without the note the next command looks again */
    }
  }
  return out;
}

function safeRecovery(dir: string): boolean {
  try {
    return stepsRecovery(dir) !== null;
  } catch {
    return false; // a task git cannot help with stays held, as it was
  }
}

/** recover what git can for these held tasks, then bring their renderings in line; under the lock */
function recoverHeld(store: Store, dirs: string[], dryRun: boolean): MigrateAction[] {
  const out: MigrateAction[] = [];
  for (const dir of dirs) {
    const rep = repairRenderings(dir, store.user, dryRun, { recover: true });
    for (const d of rep.done) out.push({ kind: 'chain', task: path.basename(dir), detail: d.replace(/^[^:]*: /, '') });
    for (const h of rep.held) out.push({ kind: 'held', task: path.basename(dir), detail: h.replace(/^[^:]*: /, '') });
  }
  return out;
}

const KNOWN_FRONT = new Set(['id', 'slug', 'title', 'status', 'owner', 'collaborators', 'tags', 'steps', 'spec_version', 'created', 'updated', 'sessions', 'digest']);

function cannotStartLog(dir: string): string | null {
  let task: Task | null;
  try {
    task = readTaskDir(dir, path.basename(dir));
  } catch (err) {
    return (err as Error).message;
  }
  if (!task) return 'task.md does not parse';
  const dup = sectionNames(task.body).find((n) => countSections(task.body, n) > 1);
  if (dup) return `"## ${dup}" appears twice — remove the duplicate by hand`;
  const extra = Object.keys(parseFrontmatter(readTextOr(taskFile(dir))).front).filter((k) => !KNOWN_FRONT.has(k));
  if (extra.length) return `frontmatter carries ${extra.join(', ')}, which a render would drop — move it into the prose`;
  return null;
}

function memoKey(root: string): boolean {
  const raw = readJsonForUpdate<Record<string, unknown>>(path.join(root, 'config.json'), {});
  return Object.prototype.hasOwnProperty.call(raw, 'memo');
}

function startLogs(store: Store, dryRun: boolean, actions: MigrateAction[]): void {
  const { fresh, refused, drift } = logState(store);
  for (const dir of fresh) {
    const task = readTaskDir(dir, path.basename(dir))!;
    actions.push({ kind: 'chain', task: task.meta.id, detail: 'log.jsonl started from task.md' });
    if (dryRun) continue;
    const body = setBlock(task.body, 'header', headerLine(task.meta));
    appendEvent(dir, { v: 1, at: task.meta.updated || task.meta.created, by: task.meta.owner, base: { meta: { ...task.meta }, body } });
    // render now, in the same run: a hand-written frontmatter normalizes here
    // rather than showing up as drift on the next one
    const out = renderFromLog(dir);
    if (out !== null && out !== readTextOr(taskFile(dir))) writeText(taskFile(dir), out);
  }
  for (const r of refused) {
    actions.push({ kind: 'chain', task: path.basename(r.dir), detail: `left on task.md, no log: ${r.why}` });
  }
  for (const dir of drift) {
    const rep = repairRenderings(dir, store.user, dryRun);
    for (const d of rep.done) actions.push({ kind: 'chain', task: path.basename(dir), detail: d.replace(/^[^:]*: /, '') });
    for (const h of rep.held) actions.push({ kind: 'held', task: path.basename(dir), detail: h.replace(/^[^:]*: /, '') });
  }
  const missing = missingAttributes(store.root);
  if (missing.length) {
    actions.push({ kind: 'chain', task: '-', detail: `.gitattributes: ${missing.join(', ')}` });
    if (!dryRun) writeAttributes(store.root);
  }
  if (memoKey(store.root)) {
    actions.push({ kind: 'chain', task: '-', detail: 'config.json: dropped memo' });
    if (!dryRun) {
      const raw = readJsonForUpdate<Record<string, unknown>>(path.join(store.root, 'config.json'), {});
      delete raw.memo;
      writeJson(path.join(store.root, 'config.json'), raw);
    }
  }
}

function writeAttributes(root: string): void {
  const file = path.join(root, '.gitattributes');
  const base = readTextOr(file);
  const add = missingAttributes(root);
  if (!add.length) return;
  const head = base ? '' : '# dolly: append-only files merge as a union, so git never stops on them\n';
  writeText(file, `${base}${base && !base.endsWith('\n') ? '\n' : ''}${head}${add.join('\n')}\n`);
}

export { REQUIRED_ATTRIBUTES };

/** config keys of features that were removed; loadConfig carries them along unread */
const DEAD_CONFIG_KEYS = ['housekeep'];

function deadConfigKeys(root: string): string[] {
  const file = path.join(root, 'config.json');
  if (!exists(file)) return [];
  const raw = readJsonForUpdate<Record<string, unknown>>(file, {});
  return DEAD_CONFIG_KEYS.filter((k) => k in raw);
}

/**
 * archive/ with no file anywhere under it. v5 removes the tree only after moving
 * tasks out of it, so a store whose archive was already empty kept the
 * directory forever. Anything a person put there keeps it alive — a .gitkeep
 * included; only Finder's .DS_Store is not anyone's file.
 */
function emptyArchive(root: string): boolean {
  const dir = path.join(root, 'archive');
  if (!isDir(dir)) return false;
  const holdsFile = (d: string): boolean =>
    listFiles(d).some((f) => f !== '.DS_Store') ||
    listDirs(d).some((sub) => holdsFile(path.join(d, sub)));
  return !holdsFile(dir);
}

function dropHousekeeping(store: Store, dryRun: boolean, actions: MigrateAction[]): void {
  const keys = deadConfigKeys(store.root);
  if (keys.length) {
    actions.push({ kind: 'chain', task: 'config', detail: `config.json: removed ${keys.join(', ')}` });
    if (!dryRun) {
      const file = path.join(store.root, 'config.json');
      const raw = readJsonForUpdate<Record<string, unknown>>(file, {});
      for (const k of keys) delete raw[k];
      writeJson(file, raw);
    }
  }
  if (emptyArchive(store.root)) {
    actions.push({ kind: 'chain', task: 'archive', detail: 'removed the empty archive/ directory' });
    if (!dryRun) rmrf(path.join(store.root, 'archive'));
  }
}

/** task directories sitting under archive/YYYY-MM/ from pre-v5 stores */
function archivedTaskDirs(store: Store): { bucket: string; name: string }[] {
  const root = path.join(store.root, 'archive');
  if (!isDir(root)) return [];
  const out: { bucket: string; name: string }[] = [];
  for (const bucket of listDirs(root)) {
    for (const name of listDirs(path.join(root, bucket))) {
      out.push({ bucket, name });
    }
  }
  return out;
}

/**
 * Undo archiving: every archived task returns to tasks/ under its own name,
 * and the `archived:` frontmatter stamp is dropped. The git history keeps both
 * sides of each move, so nothing is lost by flattening.
 */
function flattenArchives(store: Store, dryRun: boolean, actions: MigrateAction[]): void {
  const tasks = path.join(store.root, 'tasks');
  let leftovers = 0;
  for (const { bucket, name } of archivedTaskDirs(store)) {
    const src = path.join(store.root, 'archive', bucket, name);
    const dest = path.join(tasks, name);
    actions.push({
      kind: 'chain',
      task: name.replace(/-.*$/, ''),
      detail: `archive/${bucket}/${name} → tasks/${name}`,
    });
    if (dryRun) continue;
    ensureDir(tasks);
    if (exists(dest)) {
      // same-named live task should not exist alongside its archive, but never
      // overwrite one if it does — leave both and say so
      leftovers++;
      actions.push({
        kind: 'chain',
        task: name.replace(/-.*$/, ''),
        detail: `tasks/${name} already exists — left archive copy in place, merge by hand`,
      });
      continue;
    }
    move(src, dest);
    const moved = readTaskDir(dest, `tasks/${name}`);
    if (moved) {
      saveTask(moved);
    }
  }
  // only clean up when nothing was deliberately left behind — removing the tree
  // unconditionally would delete a copy we just promised to preserve
  if (!dryRun && !leftovers && isDir(path.join(store.root, 'archive'))) {
    rmrf(path.join(store.root, 'archive'));
  }
}

function markerFiles(task: Task): string[] {
  return [
    path.join(task.dir, 'task.md'),
    specFile(task.dir),
    stepsFile(task.dir),
    path.join(contextDir(task.dir), 'plan.md'),
  ];
}

export interface Pending {
  migration: Migration;
  detail: string;
}

/** migrations with work to do, in order */
export function pending(store: Store): Pending[] {
  const out: Pending[] = [];
  for (const m of MIGRATIONS) {
    const detail = m.detect(store);
    if (detail) out.push({ migration: m, detail });
  }
  return out;
}

export interface VersionState {
  store: number;
  code: number;
  /** the store was written by a newer dolly — writing to it would corrupt it */
  newer: boolean;
  pending: Pending[];
  unsafePending: Pending[];
}

/**
 * A pre-rename `.dollie/` left beside the live `.dolly/`. Not a migration: dolly
 * cannot resolve it (it will not guess which store wins), so counting it as one
 * kept a migration "pending" forever — `dolly migrate` reported changes it never
 * made, and every MCP write was refused. It is a warning a human acts on.
 */
export function legacyOrphan(store: Store): string | null {
  if (store.legacy) return null;
  const orphan = path.join(path.dirname(store.root), LEGACY_STORE_DIRNAME);
  return isDir(orphan)
    ? `${orphan} still exists beside ${store.root} — merge it by hand or delete it; dolly will not guess which wins`
    : null;
}

export function versionState(store: Store): VersionState {
  const at = storeVersion(store.root);
  const p = pending(store);
  return {
    store: at,
    code: STORE_VERSION,
    newer: at > STORE_VERSION,
    pending: p,
    unsafePending: p.filter((x) => !x.migration.safe),
  };
}

/**
 * Apply the lossless migrations without being asked, and leave the rest alone.
 *
 * Called before any command touches the store. The version stamp is only
 * advanced once nothing is pending, so a store waiting on a risky migration
 * keeps warning until a human runs `dolly migrate`.
 */
export function maybeAutoMigrate(store: Store, state = versionState(store), opts: { recover?: boolean } = {}): MigrateAction[] {
  if (state.newer) return [];
  const safe = state.pending.filter((p) => p.migration.safe);
  // a hook passes recover: false — it runs inside someone else's turn
  const recover = opts.recover === false ? [] : recoverable(store);
  const run = (): MigrateAction[] => {
    // first: a recovered task is then whole, and nothing below reports it held
    const actions: MigrateAction[] = recoverHeld(store, recover, false);
    let cur = store;
    // each hop re-detected after the one before it ran (an earlier hop can
    // leave work for a later one) — and under the lock, so from the files as
    // they are now, not as this command saw them before it held it
    for (const m of MIGRATIONS) {
      if (!m.safe || !safe.length || !m.detect(cur)) continue;
      cur = m.apply(cur, actions, false);
    }
    stampSettled(cur);
    return onceEach([...actions, ...heldRenderings(cur)]);
  };
  // a migration writes (renders, imports what a merge brought in), and so
  // does the version stamp: under the lock, so two commands starting at once
  // cannot both import the same lines, and a read-only command never writes
  // beside a writer. Never waited on for long: the records are already right,
  // the renderings can catch up on the next command
  if (safe.length || settledVersion(state.pending) > state.store || recover.length) {
    return withStoreLockOr(store.root, 'auto-migrate', run, () => heldRenderings(store), lockWait(1500));
  }
  return heldRenderings(store);
}

/** the highest version every migration up to which is done */
function settledVersion(waiting: Pending[]): number {
  const to = new Set(waiting.map((p) => p.migration.to));
  let settled = 1;
  for (const m of [...MIGRATIONS].sort((a, b) => a.to - b.to)) {
    if (to.has(m.to)) break;
    settled = m.to;
  }
  return settled;
}

/**
 * Stamp the highest version every migration up to which is done. With the
 * explicit v10 still waiting, a store is stamped 9 — enough to stop a v8
 * dolly writing v1 events into a log that holds v2 ones. Stamped even when
 * nothing had to be applied: a store migrated by hand, or created before the
 * stamp existed, is otherwise re-evaluated on every single command, forever.
 */
function stampSettled(store: Store): number | null {
  // nothing to stamp past the current version: skip the scan
  if (storeVersion(store.root) >= STORE_VERSION) return null;
  const settled = settledVersion(pending(store));
  if (settled > storeVersion(store.root) && exists(path.join(store.root, 'config.json'))) {
    stampVersion(store.root, settled);
    return settled;
  }
  return null;
}

export function migrate(store: Store, opts: { dryRun?: boolean } = {}): MigrateReport {
  const dryRun = Boolean(opts.dryRun);
  const actions: MigrateAction[] = [];
  const state = versionState(store);

  if (state.newer) {
    throw new Error(
      `this store is at schema version ${state.store} but this dolly only understands ${state.code} — ` +
        'upgrade dolly instead of migrating down, or you will corrupt a store a teammate is using',
    );
  }

  let cur = store;
  // first, what git can account for in a held steps rendering (or, dry, say
  // it would): a recovered task is whole before anything below looks at it
  const recovered = recoverHeld(cur, recoverable(cur, false), dryRun);
  actions.push(...recovered.filter((a) => a.kind !== 'held'));
  // a dry run can only report what is pending now; a real run re-detects each
  // hop after the ones before it ran (v3 merging per-step files leaves steps
  // for v10 to take)
  for (const migration of MIGRATIONS) {
    const detail = dryRun ? state.pending.find((p) => p.migration === migration)?.detail : migration.detect(cur);
    if (!detail) continue;
    actions.push({
      kind: 'chain',
      task: `v${migration.to}`,
      detail: `${migration.name} — ${detail}`,
      header: true,
    });
    cur = migration.apply(cur, actions, dryRun);
  }
  const willRecover = new Set(dryRun ? recovered.filter((a) => a.kind !== 'held').map((a) => a.task) : []);
  actions.push(...heldRenderings(cur).filter((h) => !willRecover.has(h.task) && !actions.some((a) => a.kind === 'held' && a.task === h.task)));

  if (!dryRun) {
    const stamped = stampSettled(cur);
    if (stamped !== null) {
      actions.push({
        kind: 'chain',
        task: `v${stamped}`,
        detail: `store stamped as schema version ${stamped}`,
      });
    }
  } else if (state.store !== STORE_VERSION) {
    actions.push({
      kind: 'chain',
      task: `v${STORE_VERSION}`,
      detail: `would stamp the store as schema version ${STORE_VERSION} (currently ${state.store})`,
    });
  }
  return { dryRun, actions };
}

/** the pre-0.2 per-step and per-version file merge */
function mergeLegacyLayout(store: Store, dryRun: boolean, actions: MigrateAction[]): void {
  for (const task of store.loadTasks()) {
    const label = `${task.meta.id} ${task.meta.slug}`;

    const stepsDir = legacyStepsDir(task.dir);
    if (isDir(stepsDir)) {
      const files = listFiles(stepsDir).filter((f) => /^\d+\.md$/.test(f)).sort();
      if (files.length) {
        actions.push({
          kind: 'steps',
          task: label,
          detail: `${files.length} step file(s) → context/steps.md`,
        });
        if (!dryRun) mergeSteps(task, stepsDir, files);
      } else if (!dryRun) {
        rmrf(stepsDir);
      }
    }

    const specs = legacySpecFiles(task.dir);
    if (specs.length) {
      actions.push({
        kind: 'spec',
        task: label,
        detail: `${specs.length} spec appendix file(s) → "Superseded versions" in context/spec.md`,
      });
      if (!dryRun) mergeSpecs(task, specs);
    }
  }
}

function mergeSteps(task: Task, stepsDir: string, files: string[]): void {
  let out = readTextOr(stepsFile(task.dir));
  if (!out.trim()) {
    out = [
      `<!-- dolly steps · task ${task.meta.id} · append-only, newest at the bottom -->`,
      `# Full step context — ${task.meta.title}`,
      '',
      'Short summaries live in `../task.md`. Each entry below is the full context of one step.',
      '',
    ].join('\n');
  }
  for (const f of files) {
    const id = f.replace(/\.md$/, '');
    if (out.includes(`<!-- dolly:step ${id} -->`)) continue;
    const body = stripComments(readTextOr(path.join(stepsDir, f)));
    out = appendBlock(out, `step ${id}`, body || '_(empty)_');
  }
  writeText(stepsFile(task.dir), out);
  rmrf(stepsDir);

  // point the short log at the merged file
  task.body = task.body.replace(
    /- full: `context\/steps\/(\d+)\.md`/g,
    (_m, id: string) => `full: \`steps.md#${id}\``,
  );
  saveTask(task);
}

function mergeSpecs(task: Task, specs: string[]): void {
  const doc = readSpecDoc(task.dir);
  const bodies = specs.map((f) => ({
    v: version(f),
    text: stripComments(readTextOr(path.join(contextDir(task.dir), f))),
  }));
  const newest = bodies[bodies.length - 1];
  const current = doc?.body?.trim() || newest.text;
  // the v1 spec.md carried no version marker, so the frontmatter is the
  // authority on which version is current — not whatever readSpecDoc guessed
  const currentVersion = task.meta.spec_version || doc?.version || newest.v;
  // everything below the current version becomes history
  const history = bodies
    .filter((b) => b.v < currentVersion)
    .sort((a, b) => b.v - a.v)
    .map((b) => {
      const reason = /^>\s*change reason:\s*(.+)$/m.exec(b.text)?.[1]?.trim();
      const body = b.text.replace(/^>\s*change reason:.*$/m, '').trim();
      return [
        `## v${b.v} — migrated · @${task.meta.owner}`,
        '',
        reason ? `> superseded: ${reason}` : '> superseded (reason not recorded)',
        '',
        body,
      ].join('\n');
    });

  writeText(
    specFile(task.dir),
    [
      `<!-- dolly spec · task ${task.meta.id} -->`,
      `# Spec — ${task.meta.title}`,
      '',
      `**current: v${task.meta.spec_version}** · migrated from the v1 layout` +
        (history.length ? ' · superseded versions are kept at the bottom of this file' : ''),
      '',
      '<!-- dolly:spec-current -->',
      `<!-- v${task.meta.spec_version} · ${task.meta.updated} · @${task.meta.owner} -->`,
      '',
      current,
      '<!-- /dolly:spec-current -->',
      '',
      '---',
      '',
      '## Superseded versions',
      '',
      '<!-- dolly:spec-history -->',
      history.length ? history.join('\n\n') : '_none — v1 is the first spec_',
      '<!-- /dolly:spec-history -->',
      '',
    ].join('\n'),
  );
  for (const f of specs) rmrf(path.join(contextDir(task.dir), f));
}

/* ------------------------- v6: numeric ids → hash ------------------------- */

/** rename every numerically-id'd task to a fresh hash id, references included */
function hashIds(store: Store, dryRun: boolean, actions: MigrateAction[]): void {
  const tasksDir = path.join(store.root, 'tasks');
  const taken = new Set(
    listDirs(tasksDir).map((d) => path.basename(d).split('-')[0]),
  );
  for (const task of store.loadTasks().sort((a, b) => a.meta.id.localeCompare(b.meta.id))) {
    if (!/^\d+$/.test(task.meta.id)) continue;
    let id = newHashId();
    while (taken.has(id)) id = newHashId();
    taken.add(id);

    const slug = task.meta.slug;
    const dest = path.join(tasksDir, `${id}-${slug}`);
    actions.push({
      kind: 'chain',
      task: task.meta.id,
      detail: `${task.meta.id} → ${id} (${slug})`,
    });
    if (dryRun) continue;

    // rewrite machine markers before the move; saveTask below rewrites frontmatter
    for (const rel of ['task.md', path.join('context', 'steps.md'), path.join('context', 'spec.md')]) {
      const f = path.join(task.dir, rel);
      if (!exists(f)) continue;
      const raw = readTextOr(f);
      const next = rewriteIdReferences(raw, task.meta.id, id);
      if (next !== raw) writeText(f, next);
    }

    move(task.dir, dest);
    const moved = readTaskDir(dest, `tasks/${id}-${slug}`);
    if (!moved) throw new Error(`migrate lost task ${task.meta.id} during the id rewrite`);
    moved.meta.id = id;
    saveTask(moved);
  }
}

/**
 * Exact-token replacement of the task id in the places dolly itself writes it:
 * the task heading and the file-header comments. Anything else — prose,
 * step numbers, other tasks' ids quoted in a log — is history, not state.
 */
export function rewriteIdReferences(text: string, oldId: string, newId: string): string {
  return text
    .replace(new RegExp(`^# ${oldId} ·`, 'm'), `# ${newId} ·`)
    .replace(
      new RegExp(`^(<!-- dolly (?:steps|spec|plan) · task )${oldId}\\b`, 'gm'),
      `$1${newId}`,
    );
}
