import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, exists, move, readTextOr, writeText } from './fsx.js';
import {
  appendBlock,
  appendToSection,
  getBlock,
  demoteHeadings,
  getSection,
  neutralizeMarkers,
  setBlock,
  setSection,
  TBD_LINE,
} from './md.js';
import {
  CHECKBOX,
  EVENT_VERSION,
  appendEvent,
  diffEvent,
  fold,
  hasEventLog,
  headerLine,
  nextClock,
  readEvents,
  readEventsReport,
  renderTaskMd,
  resolveBodyRefs,
} from './log.js';
import {
  appendStepRecord,
  highestStepNumber,
  newStepId,
  readStepView,
  stepRefs,
  writeStepRenderings,
  type StepBlock,
} from './steplog.js';
import { writeTaskRendering } from './renderings.js';
import { Store, readTaskDir, slugify } from './store.js';
import type { Status, Task, TaskMeta } from './types.js';
export type { Task };
import { currentSessionId } from './session.js';
import { forStore, tildeHome } from './redact.js';
import { nowIso, shortStamp } from './time.js';
import { isTaskId } from './validate.js';

export const SEC_SPEC = 'Spec';
export const SEC_CRITERIA = 'Success Criteria';
export const SEC_CONTEXT = 'Full Context';
export const SEC_LOG = 'Log';

export function taskFile(dir: string): string {
  return path.join(dir, 'task.md');
}
export function contextDir(dir: string): string {
  return path.join(dir, 'context');
}
/** current spec plus every superseded version, one file */
export function specFile(dir: string): string {
  return path.join(contextDir(dir), 'spec.md');
}
/** full context of every step — the rendering of context/steps.jsonl (steplog.ts) */
export function stepsFile(dir: string): string {
  return path.join(contextDir(dir), 'steps.md');
}
export function planFile(dir: string): string {
  return path.join(contextDir(dir), 'plan.md');
}
/** step bodies a rollup covers, rendered here verbatim (`dolly compact`) */
export function compactedFile(dir: string): string {
  return path.join(contextDir(dir), 'steps.compacted.md');
}
function pad(n: number): string {
  return String(n).padStart(4, '0');
}

/**
 * Write a task. The header block is machine-owned.
 *
 * A task with a log (every task since store v8): the change is appended to
 * `log.jsonl` as one event — a diff of what the writer built against what the
 * log already says — and task.md is rendered from the log, never from the
 * writer's copy. If the finer-grained diff would not reproduce the writer's
 * body exactly, the event carries the whole body instead: the log is always
 * the truth, and always what the writer meant.
 *
 * A log that has events but lost its base line (a hand truncation) is never
 * restarted: a new base built from task.md would replay every surviving event
 * on top of the state that already contains them. The write is refused until
 * the line is restored. An empty log has nothing to replay and starts over.
 *
 * A task without a log is a store the v8 migration has not reached (or left
 * alone): written the old way.
 */
export function saveTask(task: Task, by?: string): void {
  const body = setBlock(task.body, 'header', headerLine(task.meta));
  if (!hasEventLog(task.dir)) {
    writeText(taskFile(task.dir), renderTaskMd(task.meta, body));
    task.body = body;
    return;
  }
  const read = readEventsReport(task.dir);
  const refs = stepRefs(task.dir);
  const prev = fold(read.events, refs);
  const author = by ?? task.meta.collaborators[task.meta.collaborators.length - 1] ?? task.meta.owner;
  // the writer's own clock: an event no longer inherits a later `at` from the
  // log, which is how one skewed stamp used to freeze every write after it
  const at = task.meta.updated || nowIso();
  if (!prev) {
    assertWritable(task, read);
    appendEvent(task.dir, { v: EVENT_VERSION as 2, at, by: author, base: { meta: { ...task.meta }, body } });
  } else {
    // a rollup or a drop since this task was read re-points refs: compare like with like
    const next = { meta: task.meta, body: resolveBodyRefs(body, refs) };
    const e = diffEvent(prev, next, at, author, nextClock(read.events));
    if (e) {
      const blank = (b: string) => setBlock(b, 'header', '');
      const after = fold([...read.events, e], refs);
      if (!after || blank(after.body) !== blank(next.body)) {
        delete e.lead;
        delete e.sec;
        delete e.log;
        delete e.crit;
        e.body = blank(next.body);
      }
      appendEvent(task.dir, e);
    }
  }
  const now = fold(readEvents(task.dir), refs);
  if (!now) throw new Error(`${task.meta.id}: log.jsonl did not read back after the write`);
  // never over text task.md holds that the log does not (a merge from an
  // older dolly): the event is safe in the log, the rendering waits
  writeTaskRendering(task.dir);
  task.meta = now.meta;
  task.body = now.body;
}

/**
 * Refuse, before anything is written, a task whose log lost its base line
 * (see {@link saveTask}). Writers that touch more than task.md call it first,
 * so a refused write leaves no step body behind either.
 */
export function assertWritable(task: Task, read = hasEventLog(task.dir) ? readEventsReport(task.dir) : null): void {
  if (!read || read.events.length) return;
  if (read.others || read.problems.some((p) => p.code !== 'no-base')) {
    throw new Error(
      `${task.meta.id}: ${path.join(task.rel, 'log.jsonl')} has events but no usable base line (the first line was lost or damaged) — ` +
        'restore it from git (`git log -p -- <that file>`); dolly will not start a second history over the first',
    );
  }
}

/** a new task's log: its first line is the whole starting state */
function startEventLog(task: Task, by: string): void {
  appendEvent(task.dir, {
    v: EVENT_VERSION as 2,
    at: task.meta.created,
    by,
    base: { meta: { ...task.meta }, body: setBlock(task.body, 'header', headerLine(task.meta)) },
  });
}

export function touch(task: Task, user?: string): void {
  task.meta.updated = nowIso();
  if (user && !task.meta.collaborators.includes(user)) task.meta.collaborators.push(user);
  // remember which conversation touched this task so `dolly continue` can reopen it
  const session = currentSessionId();
  if (session && !task.meta.sessions.includes(session)) task.meta.sessions.push(session);
}

/** attribute a task to a conversation explicitly (used by reindex) */
export function linkSession(task: Task, sessionId: string): void {
  if (sessionId && !task.meta.sessions.includes(sessionId)) task.meta.sessions.push(sessionId);
}

/* ---------------------------------- log ---------------------------------- */

/**
 * One log line per event: `- `<stamp>` @user: <text>` plus indented trailers.
 * Flat and chronological so a human can read the whole history top to bottom.
 */
function logLine(user: string, text: string, trailers: string[] = []): string {
  const parts = text
    .trim()
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const lines = [`- \`${shortStamp()}\` @${user}: ${parts[0] ?? ''}`];
  for (const l of parts.slice(1)) lines.push(`  ${l}`);
  if (trailers.length) lines.push(`  ${trailers.join(' · ')}`);
  return lines.join('\n');
}

function appendLog(task: Task, user: string, text: string, trailers: string[] = []): void {
  task.body = appendToSection(task.body, SEC_LOG, logLine(user, text, trailers), true);
}

/**
 * A new step's block id: number, author and a random suffix —
 * `0013-alice~k3x9`. See {@link newStepId}.
 */
export function stepId(n: number, user: string): string {
  return newStepId(n, user);
}

/** how the short log points at a step's full context */
function stepRef(id: string): string {
  return `full: \`steps.md#${id}\``;
}

function fileList(files: string[], max: number): string {
  const shown = files.slice(0, max).map((f) => `\`${f}\``).join(', ');
  const rest = files.length - max;
  return rest > 0 ? `${shown} +${rest} more` : shown;
}

/* --------------------------------- create -------------------------------- */

export interface CreateOpts {
  title: string;
  status?: Status;
  tags?: string[];
  /** short spec text for the shared updates file */
  specShort?: string;
  /** full spec text stored as context/spec.md */
  specFull?: string;
  criteria?: string[];
}

const CONTEXT_INDEX = [
  '- full spec + every superseded version: `context/spec.md`',
  '- full context of every step: `context/steps.md`',
  '- planning interview, when the task was planned: `context/plan.md`',
].join('\n');

/** frontmatter is line-oriented, so a title can never contain a newline */
export function cleanTitle(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/**
 * Refuse a status the store's config does not list. Every reader — the session
 * hook, auto-log, review, `current` — only knows configured statuses, so a task
 * filed under a typo (`in-progress` for `working`) showed on the board and was
 * invisible everywhere else. Checked before anything is written.
 */
export function assertStatus(store: Store, status: string): void {
  if (!store.config.statuses.includes(status)) {
    throw new Error(`unknown status "${status}" — allowed: ${store.config.statuses.join(', ')}`);
  }
}

export function createTask(store: Store, opts: CreateOpts): Task {
  if (opts.status !== undefined) assertStatus(store, opts.status);
  store.init();
  opts = {
    ...opts,
    specShort: forStore(store, opts.specShort),
    specFull: forStore(store, opts.specFull),
    criteria: opts.criteria?.map((c) => forStore(store, c)),
  };
  const title = cleanTitle(opts.title);
  if (!title) throw new Error('a task needs a title');
  const id = store.nextId();
  const slug = slugify(title);
  const dir = path.join(store.tasksDir, `${id}-${slug}`);
  if (exists(dir)) throw new Error(`task dir already exists: ${dir}`);
  const now = nowIso();
  const user = store.user;

  const meta: TaskMeta = {
    id,
    slug,
    title,
    status: opts.status ?? 'todo',
    owner: user,
    collaborators: [user],
    tags: opts.tags ?? [],
    steps: 0,
    spec_version: 1,
    created: now,
    updated: now,
    sessions: currentSessionId() ? [currentSessionId()!] : [],
  };

  const criteria = opts.criteria?.length
    ? demoteHeadings(opts.criteria.map((c) => `- [ ] ${c}`).join('\n'))
    : '- [ ] _TBD_';

  const body = [
    `# ${id} · ${title}`,
    '',
    '<!-- dolly:header -->',
    headerLine(meta),
    '<!-- /dolly:header -->',
    '',
    `## ${SEC_SPEC}`,
    '',
    demoteHeadings((opts.specShort ?? '_TBD — describe what this feature must do._').trim()),
    '',
    `## ${SEC_CRITERIA}`,
    '',
    criteria,
    '',
    `## ${SEC_CONTEXT}`,
    '',
    CONTEXT_INDEX,
    '',
    `## ${SEC_LOG}`,
    '',
    '_no steps yet_',
    '',
  ].join('\n');

  ensureDir(contextDir(dir));
  const task: Task = { meta, dir, rel: path.relative(store.root, dir), body };
  startEventLog(task, user);
  saveTask(task, user);

  const specBody = (opts.specFull ?? opts.specShort ?? '').trim() || '_Spec not written yet._';
  writeText(specFile(dir), renderSpecFile(meta, 1, now, user, specBody, ''), { durable: true });
  appendStepRecord(dir, { v: 1, kind: 'head', file: 'steps', at: now, by: user, text: stepsFileHeader(meta) });
  writeStepRenderings(dir);
  return task;
}

/* ---------------------------------- spec --------------------------------- */

interface SpecDoc {
  version: number;
  at: string;
  by: string;
  body: string;
  history: string;
}

const NO_HISTORY = '_none — v1 is the first spec_';

function specStamp(version: number, at: string, by: string): string {
  return `<!-- v${version} · ${at} · @${by} -->`;
}

function renderSpecFile(
  meta: TaskMeta,
  version: number,
  at: string,
  by: string,
  body: string,
  history: string,
): string {
  const meta_line =
    `**current: v${version}** · updated ${at} by @${by}` +
    (version > 1 ? ' · superseded versions are kept at the bottom of this file' : '');
  return [
    `<!-- dolly spec · task ${meta.id} -->`,
    `# Spec — ${meta.title}`,
    '',
    meta_line,
    '',
    '<!-- dolly:spec-current -->',
    specStamp(version, at, by),
    '',
    // a spec quoting dolly's own markers would otherwise end the block early and
    // the next bump would save the truncated text as history
    neutralizeMarkers(body.trim()),
    '<!-- /dolly:spec-current -->',
    '',
    '---',
    '',
    '## Superseded versions',
    '',
    '<!-- dolly:spec-history -->',
    neutralizeMarkers((history || NO_HISTORY).trim()),
    '<!-- /dolly:spec-history -->',
    '',
  ]
    .filter((l, i, all) => !(l === '' && all[i - 1] === ''))
    .join('\n');
}

export function readSpecDoc(dir: string): SpecDoc | null {
  const raw = readTextOr(specFile(dir));
  if (!raw) return null;
  const cur = getBlock(raw, 'spec-current');
  if (cur === null) {
    // hand-edited or foreign file: treat the whole thing as the current spec
    return { version: 1, at: '', by: '', body: stripComments(raw), history: '' };
  }
  const m = /^<!--\s*v(\d+)\s*·\s*(\S+)\s*·\s*@(\S+)\s*-->/.exec(cur);
  return {
    version: m ? Number(m[1]) : 1,
    at: m ? m[2] : '',
    by: m ? m[3] : '',
    body: cur.replace(/^<!--[\s\S]*?-->\s*/, '').trim(),
    history: getBlock(raw, 'spec-history') ?? '',
  };
}

function stripComments(text: string): string {
  return text.replace(/^(<!--[\s\S]*?-->\s*)+/, '').trim();
}

/** a line git leaves in a file it could not merge */
export const CONFLICT_MARKER = /^(<{7}|={7}|>{7})(?: .*)?\r?$/m;

export interface SpecUpdate {
  /** replaces the short Spec section in task.md */
  short?: string;
  /** replaces the current spec in context/spec.md; old one moves to history */
  full?: string;
  /** the whole new list; a criterion whose text is unchanged keeps its tick */
  criteria?: string[];
  /** appended to the list as it is, ticks untouched */
  addCriteria?: string[];
  /** `criteria` may drop criteria the task has — without it, that is refused */
  replaceCriteria?: boolean;
  reason?: string;
}

/** criteria compare by what they say, not by spacing or case */
const critKey = (s: string) => s.replace(/^\s*[-*]\s*\[[ xX]\]\s*/, '').replace(/\s+/g, ' ').trim().toLowerCase();
const critText = (s: string) => s.replace(/^\s*[-*]\s*\[[ xX]\]\s*/, '').trim();
const quoteCrit = (s: string) => `"${s.length > 60 ? `${s.slice(0, 59)}…` : s}"`;

/**
 * The criteria section a spec update leaves, and what it did to the list.
 * Replacing used to reset every tick and could turn five criteria into one
 * with a log line that said only "criteria updated" — a recorded Lesson.
 */
function nextCriteria(task: Task, replace: string[], add: string[], allowDrop: boolean): { section: string; added: string[]; removed: string[] } | null {
  if (!replace.length && !add.length) return null;
  const have = criteriaList(task);
  const haveKeys = new Set(have.map((c) => critKey(c.text)));
  if (add.length) {
    const added = [...new Map(add.map((c) => [critKey(c), critText(c)])).entries()].filter(([k]) => k && !haveKeys.has(k)).map(([, t]) => t);
    // the old section as it stands — prose and ticks — minus a placeholder
    const kept = (getSection(task.body, SEC_CRITERIA) ?? '')
      .split('\n')
      .filter((l) => {
        const m = CHECKBOX.exec(l);
        return !(m && TBD_LINE.test(m[4].trim()));
      })
      .join('\n')
      .trim();
    const lines = added.map((t) => `- [ ] ${t}`);
    return { section: [kept, ...lines].filter(Boolean).join('\n'), added, removed: [] };
  }
  const want = [...new Map(replace.map((c) => [critKey(c), critText(c)])).entries()].filter(([k]) => k);
  const wantKeys = new Set(want.map(([k]) => k));
  const removed = have.filter((c) => !wantKeys.has(critKey(c.text))).map((c) => c.text);
  if (removed.length && !allowDrop) {
    throw new Error(
      `${task.meta.id}: these criteria would replace the list and drop ${removed.length} of its ${have.length}: ` +
        `${removed.map(quoteCrit).join(', ')}. To append instead, use --add-criteria (MCP: addCriteria); to drop them on purpose, add --replace-criteria (MCP: replaceCriteria)`,
    );
  }
  const ticked = new Set(have.filter((c) => c.checked).map((c) => critKey(c.text)));
  const added = want.filter(([k]) => !haveKeys.has(k)).map(([, t]) => t);
  const section = want.map(([k, t]) => `- [${ticked.has(k) ? 'x' : ' '}] ${t}`).join('\n');
  return { section, added, removed };
}

export function updateSpec(store: Store, task: Task, up: SpecUpdate): number {
  const user = store.user;
  const full = forStore(store, up.full?.trim() ?? '');
  const short = forStore(store, up.short?.trim() ?? '');
  const crit = (up.criteria ?? []).map((c) => forStore(store, c.trim())).filter(Boolean);
  const addCrit = (up.addCriteria ?? []).map((c) => forStore(store, c.trim())).filter(Boolean);
  if (crit.length && addCrit.length) throw new Error('pass the new list (criteria) or criteria to append (addCriteria), not both');
  if (!full && !short && !crit.length && !addCrit.length) throw new Error('nothing to change — pass a short spec, a full spec, or criteria');
  // every check before any write: a guard that throws after spec.md was already
  // rewritten left the two files disagreeing about the version
  const reason = forStore(store, up.reason?.trim() ?? '');
  const critChange = nextCriteria(task, crit, addCrit, Boolean(up.replaceCriteria));

  if (full) {
    const raw = readTextOr(specFile(task.dir));
    const conflict = CONFLICT_MARKER.exec(raw);
    if (conflict) {
      throw new Error(
        `${task.meta.id}: context/spec.md still holds a merge conflict (line ${raw.slice(0, conflict.index).split('\n').length}: "${conflict[0].trim()}") — ` +
          'resolve it first; a bump now would file both sides and the markers away as history',
      );
    }
    const prev = readSpecDoc(task.dir);
    // the higher of the log's version and the file's: a bump whose event never
    // landed (a crash between the two writes) left spec.md one ahead, and
    // reusing that number filed "v2 superseded by v2"
    const version = Math.max(task.meta.spec_version, prev?.version ?? 0) + 1;
    task.meta.spec_version = version;

    let history = prev?.history === NO_HISTORY ? '' : (prev?.history ?? '');
    if (prev && prev.body) {
      const entry = [
        `## v${prev.version} — ${prev.at || 'unknown date'} · @${prev.by || 'unknown'}`,
        '',
        reason ? `> superseded by v${version}: ${reason}` : `> superseded by v${version}`,
        '',
        prev.body,
      ].join('\n');
      history = history ? `${entry}\n\n${history}` : entry;
    }
    writeText(specFile(task.dir), renderSpecFile(task.meta, version, nowIso(), user, full, history), { durable: true });
  }

  if (short) task.body = setSection(task.body, SEC_SPEC, short);
  if (critChange) task.body = setSection(task.body, SEC_CRITERIA, demoteHeadings(critChange.section));
  // which criteria came and went, by text: the list is what a reviewer ticks
  const critNote = critChange
    ? [
        critChange.added.length ? `added ${critChange.added.map(quoteCrit).join(', ')}` : '',
        critChange.removed.length ? `removed ${critChange.removed.map(quoteCrit).join(', ')}` : '',
      ].filter(Boolean)
    : [];
  const critTrailer = critNote.length ? [`criteria: ${critNote.join('; ')}`] : [];
  if (full) {
    appendLog(task, user, `spec → v${task.meta.spec_version}. ${reason}`.trim(), [
      `previous version kept in \`spec.md\``,
      ...critTrailer,
    ]);
  } else {
    // no version bump, but still history: "never silently rewrite" covers the
    // summary and the criteria as much as the full spec
    const what = [short && 'short spec', critChange && 'criteria'].filter(Boolean).join(' + ');
    appendLog(task, user, `${what} updated.${reason ? ` ${reason}` : ''}`, critTrailer);
  }
  touch(task, user);
  saveTask(task, user);
  return task.meta.spec_version;
}

/* ---------------------------------- steps -------------------------------- */

function stepsFileHeader(meta: TaskMeta): string {
  return [
    `<!-- dolly steps · task ${meta.id} · append-only, newest at the bottom -->`,
    `# Full step context — ${meta.title}`,
    '',
    'Short summaries live in `../task.md`. Each entry below is the full context of one step:',
    'decisions and why, options rejected, gotchas, snippets, what to do next.',
    '',
  ].join('\n');
}

export interface StepInput {
  summary: string;
  files?: string[];
  /** long-form context: decisions, dead ends, snippets, next hints */
  detail?: string;
  status?: Status;
  /** provenance for imported steps, e.g. `session <id> · turn <uuid>` */
  source?: string;
  /** keep `detail` out of the committed store: see {@link writePrivateNote} */
  private?: boolean;
}

/** where a task's private notes live: gitignored, this machine only */
export function privateNotesFile(store: Store, task: Task): string {
  return path.join(store.root, '.local', 'private', `${task.meta.id}.md`);
}

/**
 * `dolly step --private`: the step's body is appended to
 * `.local/private/<id>.md` — gitignored, so it never reaches a commit — and the
 * committed log line says a private note exists and where. Returns that path,
 * store-relative.
 */
function writePrivateNote(store: Store, task: Task, id: string, text: string): string {
  if (!isTaskId(task.meta.id)) throw new Error(`refusing a private note for a task whose id is not a task id: ${JSON.stringify(task.meta.id)}`);
  const file = privateNotesFile(store, task);
  const prev = readTextOr(file) || `# Private notes — ${task.meta.id} ${task.meta.title}\n\nThis machine only (\`.dolly/.local/\` is gitignored). Not in steps.md, not committed.\n`;
  writeText(file, `${prev.replace(/\n*$/, '\n')}\n## ${id} · ${nowIso()} · @${store.user}\n\n${text.trim()}\n`, { durable: true });
  return path.relative(store.root, file).split(path.sep).join('/');
}

/** this machine's private step notes for a task, or '' */
export function privateNotes(store: Store, task: Task): string {
  return isTaskId(task.meta.id) ? readTextOr(privateNotesFile(store, task)) : '';
}

/** most files a log line names before it says "+N more" */
const LOG_FILES = 6;

export function addStep(store: Store, task: Task, input: StepInput): number {
  const user = store.user;
  if (input.status !== undefined) assertStatus(store, input.status);
  assertWritable(task);
  setBlock(task.body, 'header', ''); // a broken header refuses the write before the body is recorded
  const view = readStepView(task.dir);
  const n = nextStepNumber(task, view);
  const id = stepId(n, user);
  task.meta.steps = n;

  const files = normalizeFiles(store.project, input.files ?? []);
  // an import's text came from a transcript nobody reviewed: always scrubbed;
  // what an agent or person wrote, unless they turned it off for themselves
  const machine = input.source !== undefined;
  const summary = forStore(store, input.summary, machine);
  const own = forStore(store, input.detail?.trim() ?? '', machine);
  // --private: the body stays on this machine; the committed record says so
  const priv = input.private && own ? writePrivateNote(store, task, id, own) : null;
  // the short log keeps LOG_FILES; past that, the step's body is the only
  // place the whole list survives, so one gets written even with no detail
  // note — `dolly why` reads it from there
  const detail = (priv ? '' : own) || (files.length > LOG_FILES ? '_No detail note — entry kept for the full file list._' : '');

  const trailers: string[] = [];
  if (files.length) trailers.push(`files: ${fileList(files, LOG_FILES)}`);
  if (detail) trailers.push(stepRef(id));
  if (priv) trailers.push(`private note: on @${user}'s machine only (\`${priv}\`)`);
  appendLog(task, user, summary, trailers);

  if (detail) {
    const at = nowIso();
    const status = input.status ?? task.meta.status;
    const entry = [
      `## ${pad(n)} · ${at} · @${user}`,
      '',
      `- task status: ${status}`,
      files.length ? `- files: ${files.map((f) => `\`${f}\``).join(', ')}` : '- files: none',
      ...(input.source ? [`- source: ${input.source}`] : []),
      '',
      detail,
    ].join('\n');
    // the body first, the log line after: a crash in between leaves a step
    // with no summary line, never a summary pointing at nothing
    if (view.logged) {
      appendStepRecord(task.dir, {
        v: 1,
        kind: 'step',
        id,
        n,
        at,
        by: user,
        status,
        ...(files.length ? { files } : {}),
        ...(input.source ? { source: input.source } : {}),
        // escaped once, here: the rendering shows the record as it is
        text: neutralizeMarkers(entry),
      });
      writeStepRenderings(task.dir);
    } else {
      const raw = readTextOr(stepsFile(task.dir));
      writeText(stepsFile(task.dir), appendBlock(raw || stepsFileHeader(task.meta), `step ${id}`, entry));
    }
  }

  if (input.status && input.status !== task.meta.status) {
    appendLog(task, user, `status ${task.meta.status} → ${input.status}.`);
    task.meta.status = input.status;
  }
  touch(task, user);
  saveTask(task, user);
  return n;
}

/**
 * Repo-relative, `/`-separated, no `./` — the one spelling every recorded file
 * uses, so `dolly why ./src/a.ts` finds a step that logged `src/a.ts`.
 */
export function normalizeFiles(project: string, files: string[]): string[] {
  const out: string[] = [];
  for (const raw of files) {
    let f = raw.trim();
    if (!f) continue;
    if (path.isAbsolute(f)) {
      // outside the project, a path under home still must not name its user
      f = insideProject(project, f) ?? tildeHome(f);
    }
    // `src/../src/a.ts` and `./a.ts` are `src/a.ts` and `a.ts`: one file, one spelling
    f = path.posix.normalize(f.split(path.sep).join('/')).replace(/^(\.\/)+/, '').replace(/\/$/, '');
    if (f && f !== '.' && !out.includes(f)) out.push(f);
  }
  return out;
}

/**
 * The path from the project to `abs`, or null outside it. Compared as the
 * filesystem sees both when the plain answer climbs out: a symlinked
 * checkout (`/var/…` vs `/private/var/…` on macOS) is the same project.
 */
function insideProject(project: string, abs: string): string | null {
  const plain = path.relative(project, abs);
  const ok = (r: string) => Boolean(r) && !r.startsWith('..') && !path.isAbsolute(r);
  if (ok(plain)) return plain;
  const real = path.relative(realPrefix(project), realPrefix(abs));
  return ok(real) ? real : null;
}

/** a path with symlinks resolved as far as it exists; the rest kept as written */
function realPrefix(p: string): string {
  let head = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(head), ...tail);
    } catch {
      const up = path.dirname(head);
      if (up === head) return path.resolve(p);
      tail.unshift(path.basename(head));
      head = up;
    }
  }
}

/**
 * A file as a person or agent typed it, in the form steps record it
 * (project-relative, `/`-separated). Typed from a subdirectory, `core/lock.ts`
 * means `src/core/lock.ts` — but an agent there may type the recorded form
 * too, so what exists on disk decides, then what the store already recorded
 * (`known`), then where it was typed. Letter case is the directory's, or the
 * one spelling the store recorded: `SRC/core/lock.ts` on a case-insensitive
 * disk is `src/core/lock.ts`.
 */
export function typedFile(project: string, cwd: string, raw: string, known?: ReadonlySet<string>): string {
  const f = raw.trim();
  if (!f) return '';
  // a cwd outside the project (a test runner, an MCP server started elsewhere) says nothing about it
  const here = path.relative(realPrefix(project), realPrefix(cwd));
  const inside = !here.startsWith('..') && !path.isAbsolute(here);
  const tries = path.isAbsolute(f) ? [f] : [...new Set([...(inside ? [path.resolve(cwd, f)] : []), path.resolve(project, f)])];
  const rels = tries.map((abs) => normalizeFiles(project, [abs])[0] ?? '');
  const onDisk = tries.findIndex((abs) => exists(abs));
  const pick = onDisk >= 0 ? rels[onDisk] : (rels.find((r) => known?.has(r)) ?? rels[0]);
  if (!pick || known?.has(pick)) return pick;
  if (onDisk >= 0) return diskCase(project, pick);
  const lower = pick.toLowerCase();
  const same = known ? [...known].filter((k) => k.toLowerCase() === lower) : [];
  return same.length === 1 ? same[0] : pick;
}

/** each segment of an existing project-relative path as its directory lists it */
function diskCase(project: string, rel: string): string {
  if (path.isAbsolute(rel) || rel.startsWith('..') || rel.startsWith('~')) return rel;
  let dir = project;
  const out: string[] = [];
  for (const seg of rel.split('/')) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return rel;
    }
    const exact = names.includes(seg) ? seg : names.filter((n) => n.toLowerCase() === seg.toLowerCase());
    const name = typeof exact === 'string' ? exact : exact.length === 1 ? exact[0] : seg;
    out.push(name);
    dir = path.join(dir, name);
  }
  return out.join('/');
}

/** one step or rollup body, and what is known about it */
export type StepEntry = StepBlock;

/**
 * The number the next step (or rollup) takes. The counter alone is not enough:
 * two branches that each logged step N merge into a counter of N+1 while the
 * record holds N twice — and a compacted or superseded body keeps its number,
 * so every body ever recorded counts.
 */
export function nextStepNumber(task: Task, view = readStepView(task.dir)): number {
  return Math.max(task.meta.steps, highestStepNumber(view)) + 1;
}

/** live rollups, oldest first — normally one */
export function rollupEntries(dir: string): StepEntry[] {
  return readStepView(dir).live.filter((b) => b.kind === 'rollup');
}

/**
 * Every step's full context, oldest first, from steps.jsonl (or, before the
 * v10 migration, steps.md). `compacted` adds the bodies a rollup moved aside —
 * anything that must see every step ever logged (imported turns, recorded
 * files) asks for them.
 */
export function stepEntries(dir: string, opts: { compacted?: boolean } = {}): StepEntry[] {
  const v = readStepView(dir);
  const live = v.live.filter((b) => b.kind === 'step');
  return opts.compacted ? [...v.compacted.filter((b) => b.kind === 'step'), ...live] : live;
}

/* -------------------------------- rollups -------------------------------- */

export interface RollupInput {
  /** the agent-written rollup itself */
  prose: string;
  /** live blocks it replaces, rollups included: `step 0004-…`, `rollup 0009-…` */
  covered: string[];
  /** step range the new rollup speaks for, e.g. `0001`–`0026` */
  from: string;
  through: string;
}

function compactedHeader(meta: TaskMeta): string {
  return [
    `<!-- dolly steps (compacted) · task ${meta.id} · moved here verbatim by \`dolly compact\` -->`,
    `# Compacted step context — ${meta.title}`,
    '',
    'These bodies were rolled up into a `rollup` entry in `steps.md`, which is what `dolly context` shows.',
    'Nothing here was edited; `dolly recall` still searches it.',
    '',
  ].join('\n');
}

/** a task whose steps are still in steps.md cannot record a rollup or a drop */
function needStepLog(task: Task, what: string): void {
  if (!readStepView(task.dir).logged) {
    throw new Error(
      `${task.meta.id}: ${what} needs this task's steps in context/steps.jsonl — run \`dolly migrate\` first (it imports steps.md as it is)`,
    );
  }
}

/**
 * Replace live step bodies with one agent-written rollup. Steps stay
 * append-only: the rollup is one more record naming the ids it covers, and
 * rendering moves those bodies — verbatim, still searchable — from steps.md to
 * steps.compacted.md. Nothing is edited or deleted, so there is no window in
 * which a body is in neither file, and nothing for a merge to collide on.
 */
export function addRollup(store: Store, task: Task, input: RollupInput): number {
  const user = store.user;
  const prose = forStore(store, input.prose.trim());
  if (!prose) throw new Error('refusing to save an empty rollup');
  if (!input.covered.length) throw new Error('nothing to roll up');
  needStepLog(task, 'a rollup');
  assertWritable(task);
  setBlock(task.body, 'header', '');
  const view = readStepView(task.dir);
  const live = new Set(view.live.map((b) => b.id));
  const ids = input.covered.map((c) => c.replace(/^(step|rollup)\s+/, ''));
  const missing = ids.filter((id) => !live.has(id));
  if (missing.length) throw new Error(`no live block ${missing.join(', ')} in steps.md — it was moved or dropped since the material was printed`);
  const n = nextStepNumber(task, view);
  const id = stepId(n, user);
  const at = nowIso();
  if (view.heads.compacted === undefined) {
    appendStepRecord(task.dir, { v: 1, kind: 'head', file: 'compacted', at, by: user, text: compactedHeader(task.meta) });
  }
  const entry = [
    `## ${pad(n)} · ${at} · @${user}`,
    '',
    `- covers: steps ${input.from}–${input.through.replace(/-.*$/, '')}`,
    '- moved: `steps.compacted.md`',
    '',
    prose,
  ].join('\n');
  appendStepRecord(task.dir, { v: 1, kind: 'rollup', id, n, at, by: user, covers: [...new Set(ids)], text: neutralizeMarkers(entry) });
  writeStepRenderings(task.dir);

  task.meta.steps = n;
  appendLog(task, user, `rolled up steps ${input.from}–${input.through.replace(/-.*$/, '')} into one note; their bodies moved verbatim to steps.compacted.md.`, [stepRef(id)]);
  touch(task, user);
  saveTask(task, user);
  return n;
}

/**
 * Stop rendering some step bodies — `reindex --rebuild` superseding a
 * session's imported steps. The bodies stay in steps.jsonl; the Log's refs to
 * them render as `full: _<note>_`.
 */
export function dropSteps(store: Store, task: Task, ids: string[], note: string): number {
  if (!ids.length) return 0;
  needStepLog(task, 'superseding steps');
  appendStepRecord(task.dir, { v: 1, kind: 'drop', at: nowIso(), by: store.user, ids: [...new Set(ids)], note });
  writeStepRenderings(task.dir);
  saveTask(task, store.user);
  return ids.length;
}

/* -------------------------------- retitle -------------------------------- */

/**
 * Rename a task. The id is the stable handle, so the directory slug follows the
 * title — a stale slug in every path is exactly the kind of drift dolly exists
 * to prevent. Returns the task at its new location.
 */
export function retitle(store: Store, task: Task, title: string): Task {
  const next = cleanTitle(title);
  if (!next) throw new Error('a task needs a title');
  const from = task.meta.title;
  if (from === next) return task;
  // the destination is built from the id: one that is not a real id (`../x`
  // from a doctored log) would move the directory out of the store
  if (!isTaskId(task.meta.id)) throw new Error(`refusing to move a task whose id is not a task id: ${JSON.stringify(task.meta.id)}`);
  const slug = slugify(next);
  const dest = path.join(path.dirname(task.dir), `${task.meta.id}-${slug}`);
  // every check before any write: a refusal after the save left the new title
  // recorded on a task that never moved
  if (slug !== task.meta.slug && path.resolve(dest) !== path.resolve(task.dir) && exists(dest)) {
    throw new Error(`cannot move task: ${dest} already exists`);
  }

  task.meta.title = next;
  task.meta.slug = slug;
  // a replacer function: a string replacement would expand `$&`, `$'` and `$$`
  // inside the title
  task.body = task.body.replace(/^#\s+.*$/m, () => `# ${task.meta.id} · ${next}`);
  appendLog(task, store.user, `retitled: "${from}" → "${next}".`);
  touch(task, store.user);
  saveTask(task, store.user);

  if (path.resolve(dest) === path.resolve(task.dir)) return task;
  move(task.dir, dest);
  const moved = readTaskDir(dest, path.relative(store.root, dest));
  if (!moved) throw new Error(`retitle failed for ${task.meta.id}`);
  return moved;
}

/* --------------------------------- status -------------------------------- */

export function setStatus(store: Store, task: Task, status: Status, note?: string): void {
  assertStatus(store, status);
  const from = task.meta.status;
  if (from === status && !note) {
    // `dolly status X working` on a task already working is how a new
    // conversation says "this one is mine now": attach it, so auto-log follows
    const session = currentSessionId();
    if (session && !task.meta.sessions.includes(session)) {
      touch(task, store.user);
      saveTask(task, store.user);
    }
    return;
  }
  task.meta.status = status;
  // a note on a task already in that status is a note, not a transition:
  // "status validating → validating" read as a move that never happened
  const move = from === status ? `status ${status} (unchanged).` : `status ${from} → ${status}.`;
  const said = forStore(store, note?.trim() ?? '');
  appendLog(task, store.user, `${move}${said ? ` ${said}` : ''}`);
  touch(task, store.user);
  saveTask(task, store.user);
}

/* -------------------------------- criteria ------------------------------- */

export interface Criterion {
  /** 1-based, counting checkbox lines only */
  index: number;
  checked: boolean;
  text: string;
}

/** a real criterion line — `- [ ] _TBD_` is a placeholder, not a promise to verify */
function checkbox(line: string): RegExpExecArray | null {
  const m = CHECKBOX.exec(line);
  return m && !TBD_LINE.test(m[4].trim()) ? m : null;
}

/** where task.md's Success Criteria section sits, as body line numbers */
function criteriaRange(lines: string[]): [number, number] | null {
  // case-insensitive, like getSection: `## Success criteria` is the same section
  const start = lines.findIndex((l) => new RegExp(`^##[ \\t]+${SEC_CRITERIA}[ \\t]*$`, 'i').test(l));
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length && !/^##[ \t]/.test(lines[end])) end++;
  return [start + 1, end];
}

/** the checkbox lines of task.md's Success Criteria; other shapes are not toggleable */
export function criteriaList(task: Task): Criterion[] {
  const lines = task.body.split('\n');
  const r = criteriaRange(lines);
  if (!r) return [];
  const out: Criterion[] = [];
  for (let i = r[0]; i < r[1]; i++) {
    const m = checkbox(lines[i]);
    if (m) out.push({ index: out.length + 1, checked: m[2] !== ' ', text: m[4].trim() });
  }
  return out;
}

/**
 * Tick or untick one criterion. Only the box character changes — the line is
 * prose someone wrote, and the log records who ticked it. Returns false when
 * it already had that state (nothing written).
 */
export function setCriterion(store: Store, task: Task, index: number, checked: boolean): boolean {
  const lines = task.body.split('\n');
  const r = criteriaRange(lines);
  let seen = 0;
  for (let i = r ? r[0] : 0; r && i < r[1]; i++) {
    const m = checkbox(lines[i]);
    if (!m || ++seen !== index) continue;
    if ((m[2] !== ' ') === checked) return false;
    lines[i] = `${m[1]}${checked ? 'x' : ' '}${m[3]}${m[4]}`;
    task.body = lines.join('\n');
    const text = m[4].trim();
    // "criteria …" so the log reads it as a note, not as a step's outcome
    appendLog(task, store.user, `criteria: #${index} ${checked ? 'checked' : 'unchecked'} — ${text.length > 80 ? `${text.slice(0, 79)}…` : text}`);
    touch(task, store.user);
    saveTask(task, store.user);
    return true;
  }
  throw new Error(`${task.meta.id} has no criterion #${index} (it has ${seen} checkbox${seen === 1 ? '' : 'es'})`);
}

/** what the agent said when it handed the task over: the latest move into `status` */
export function handoffNote(task: Task, status: Status): string | null {
  const esc = status.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^- \`[^\`]*\`\\s*@\\S+?: status (?:\\S+ → ${esc}|${esc} \\(unchanged\\))\\.(.*)$`);
  let note: string | null = null;
  const lines = logSection(task).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (!m) continue;
    const parts = [m[1].trim()];
    // the note's continuation lines, up to the next entry
    for (let k = i + 1; k < lines.length && /^\s+\S/.test(lines[k]); k++) parts.push(lines[k].trim());
    note = parts.filter(Boolean).join('\n');
  }
  return note;
}

/* ---------------------------------- read --------------------------------- */

export function reload(_store: Store, task: Task): Task {
  const t = readTaskDir(task.dir, task.rel);
  if (!t) throw new Error(`task disappeared: ${task.dir}`);
  return t;
}

export function shortSpec(task: Task): string {
  return getSection(task.body, SEC_SPEC) ?? '';
}

export function criteria(task: Task): string {
  return getSection(task.body, SEC_CRITERIA) ?? '';
}

export function logSection(task: Task): string {
  return getSection(task.body, SEC_LOG) ?? '';
}

export function fullSpec(task: Task): string {
  return readSpecDoc(task.dir)?.body ?? '';
}

export function specHistory(task: Task): string {
  const h = readSpecDoc(task.dir)?.history ?? '';
  return h === NO_HISTORY ? '' : h;
}

export function plan(task: Task): string {
  return readTextOr(planFile(task.dir));
}

/** last N step entries, oldest first. n <= 0 returns all. */
export function recentStepDetails(task: Task, n: number): StepEntry[] {
  const all = stepEntries(task.dir);
  return n <= 0 ? all : all.slice(-n);
}
