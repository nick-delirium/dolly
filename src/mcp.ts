/**
 * MCP stdio server — line-delimited JSON-RPC 2.0, tools only.
 * Hand-rolled so dolly stays dependency-free; the surface mirrors the CLI.
 */
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDir } from './core/fsx.js';
import { changedFiles } from './core/git.js';
import { dollyHome } from './core/home.js';
import { handlesOf } from './core/identity.js';
import { inside } from './core/manifest.js';
import { withStoreLock } from './core/lock.js';
import { VERSION } from './core/pkg.js';
import {
  addPlanQA,
  checkPlan,
  finalizePlan,
  setPlanSection,
  startPlan,
  PLAN_PROMPTS,
} from './core/plan.js';
import { planCompaction, rollupMaterial, saveRollup } from './core/compact.js';
import { LESSONS_SOFT_CAP, dayMaterial, saveDream, weekMaterial } from './core/dream.js';
import { knownStores, parseSince, recall, why } from './core/recall.js';
import { CONTEXT_BUDGET, printableLine, renderBoard, renderContext, renderRecall, renderWhy, renderWhyMany } from './core/render.js';
import { STORE_DIRNAME, Store, currentTask, locateStore, storeConflict, type RefMode } from './core/store.js';
import { enableRunMemo, forgetRunMemo } from './core/run.js';
import { currentSessionId, preferHarnessSession } from './core/session.js';
import { addStep, createTask, retitle, setStatus, updateSpec } from './core/task.js';
import type { Task } from './core/types.js';
import { codeMapLine, ensureProject, projectDigest, projectStatus, setProjectSection } from './core/project.js';
import { relatedByFiles } from './core/related.js';
import { legacyOrphan, maybeAutoMigrate, versionState } from './migrate.js';
import {
  applyReindex,
  importedTurns,
  loadTranscript,
  renderDigest,
  selectSegments,
  type ReindexOpts,
} from './reindex.js';

/**
 * The revisions this server speaks: the initialize-handshake ("legacy") line,
 * 2024-11-05 through 2025-11-25. The newest is offered to a client asking for
 * anything else. A 2026-07-28 ("modern", handshake-less) client probes with
 * `server/discover` first; that is answered method-not-found, which is how
 * the spec has such a client fall back to `initialize`.
 */
const PROTOCOL = '2025-11-25';
const SUPPORTED = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
/** the one revision that has JSON-RPC batches: 2025-06-18 removed them again */
const BATCHING = new Set(['2025-03-26']);
const SERVER = { name: 'dolly', version: VERSION };
/** how long a tool call waits for the client's answer to roots/list */
const ROOTS_WAIT_MS = 3000;

type Json = Record<string, any>;

interface Tool {
  name: string;
  description: string;
  inputSchema: Json;
  run(a: Json): string;
}

const S = (description: string) => ({ type: 'string', description });
const SArr = (description: string) => ({
  type: 'array',
  items: { type: 'string' },
  description,
});
// what a ref may be, and that omitting it means current, is said once in the
// server instructions — repeated in every tool it cost ~1.3KB of schema per session
const REF = { type: 'string' };
// likewise `project`: declared on every tool, explained once
const PROJECT = { type: 'string' };

/* ------------------------------ which store ------------------------------ */

/** what the client told us about itself, and the roots it gave */
const session: {
  protocol: string | null;
  initialized: boolean;
  /** the client declared the roots capability */
  roots: boolean;
  /** the roots it listed (absolute directories); null until it has answered */
  rootDirs: { dir: string; name: string | null }[] | null;
  /** why there are no roots to go by */
  rootsWhy: string | null;
  waiting: Promise<void> | null;
} = { protocol: null, initialized: false, roots: false, rootDirs: null, rootsWhy: 'the client did not offer roots', waiting: null };

/** where this call's store came from, and whether a write may create it there */
interface Where {
  store: Store;
  /** a write may create the store here: it is a project */
  creatable: boolean;
  why: string;
}

let current: Where | null = null;

const home = () => dollyHome();

/** a directory that is somebody's project rather than their home or the filesystem root */
function projectish(dir: string): boolean {
  const d = path.resolve(dir);
  return d !== path.parse(d).root && d !== path.resolve(home()) && d !== path.resolve(os.homedir());
}

function storeAt(dir: string, origin: string, explicit: boolean): Where {
  const store = Store.open(dir);
  // ~/.dolly is dolly's own home, never a project store
  const own = path.resolve(store.root) === path.join(path.resolve(home()), STORE_DIRNAME);
  // DOLLY_DIR names the store itself; anything else must look like a project
  const creatable = !own && (store.kind === 'env' || (projectish(store.project) && (explicit || store.kind !== 'global')));
  const why = creatable
    ? ''
    : `${origin} (${store.project}) is not inside a project${own ? ' — it is your home' : store.kind === 'global' ? ' (no git repo)' : ''}, so dolly will not create a store there. Pass project (the repo's absolute path), or run \`dolly init\` in the project`;
  return { store, creatable, why };
}

/** `project` as the caller gave it: an absolute dir, a file:// URI, or a root's name */
function projectDir(raw: string): string {
  const named = session.rootDirs?.find((r) => r.name === raw);
  if (named) return named.dir;
  let dir = raw;
  if (/^file:\/\//i.test(raw)) {
    try {
      dir = fileURLToPath(raw);
    } catch {
      throw new Error(`project: not a usable file:// URI — ${raw}`);
    }
  }
  if (!path.isAbsolute(dir)) throw new Error('project must be an absolute directory path (or a file:// URI, or the name of one of the client\'s roots)');
  if (!isDir(dir)) throw new Error(`project: no such directory — ${dir}`);
  return path.resolve(dir);
}

/**
 * The store a call works on. In order: DOLLY_DIR (the environment pinned
 * it); `project` on the call; the client's roots — the one root, or the one
 * root with a store, or the one holding this server's cwd — never a guess
 * between several; the server's cwd when the client gave no roots.
 */
function resolveWhere(a: Json): Where {
  if (process.env.DOLLY_DIR?.trim()) return storeAt(process.cwd(), 'DOLLY_DIR', true);
  if (typeof a.project === 'string' && a.project.trim()) return storeAt(projectDir(a.project.trim()), 'project', true);
  const roots = (session.rootDirs ?? []).filter((r) => isDir(r.dir));
  if (roots.length) {
    if (roots.length === 1) return storeAt(roots[0].dir, 'the client root', true);
    const seen = new Map<string, Where>();
    for (const r of roots) {
      const w = storeAt(r.dir, 'the client root', true);
      if (!seen.has(w.store.root)) seen.set(w.store.root, w);
    }
    const all = [...seen.values()];
    if (all.length === 1) return all[0];
    const withStore = all.filter((w) => w.store.exists);
    if (withStore.length === 1) return withStore[0];
    const cwd = process.cwd();
    const pool = withStore.length ? withStore : all;
    const holding = pool.filter((w) => inside(cwd, w.store.project));
    if (holding.length === 1) return holding[0];
    const list = roots.map((r) => r.dir).join(', ');
    throw new Error(
      withStore.length
        ? `the client has ${roots.length} roots and ${withStore.length} of them have a dolly store (${withStore.map((w) => w.store.project).join(', ')}) — pass project to say which`
        : `the client has ${roots.length} roots (${list}) and none has a dolly store — pass project to say which, or run \`dolly init\` in one`,
    );
  }
  return storeAt(process.cwd(), `the MCP server's working directory${session.rootsWhy ? ` (${session.rootsWhy})` : ''}`, false);
}

function store(): Store {
  if (!current) current = resolveWhere({});
  return current.store;
}

/**
 * The task a call names. Same policy as the CLI (Store.resolveMatch): a write
 * takes only a ref that names its task, a read may guess — and `note` says
 * which task it took, so the model can tell a guess from what it asked for.
 */
function open(ref: string, mode: RefMode = 'read'): { s: Store; t: Task; note: string } {
  const s = store();
  if (!s.exists) throw new Error(`dolly not initialized in ${s.project} — run \`dolly init\` there`);
  const { task, match } = s.resolveMatch(String(ref), mode);
  const note = match === 'closest' ? `(ref "${printableLine(String(ref), 80)}" is closest to ${task.meta.id} "${printableLine(task.meta.title, 80)}" — pass the id to be sure)\n\n` : '';
  return { s, t: task, note };
}

/**
 * The store, created if this is a project. A client launched from $HOME with
 * no roots once got a store silently created under ~/.dolly/projects/ by its
 * first dolly_task_new: an MCP write never creates one where nothing says
 * there is a project.
 */
function writable(): Store {
  const s = store();
  if (!s.exists && current && !current.creatable) throw new Error(current.why);
  s.init();
  return s;
}

/**
 * The task-memory core of the CLI. Deliberately absent: `setup`/`init` (an
 * interactive screen — a prompt on a JSON-RPC stream hangs the client),
 * `continue` (spawns a TUI), and the maintenance commands (`retitle`,
 * `config`, `whoami`, `migrate`, `install`, `update`) — an agent with a shell
 * runs those through the CLI.
 */
const TOOLS: Tool[] = [
  {
    name: 'dolly_board',
    description: 'Task board by status, and which task is active.',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT,
        status: S('Only this status.'),
        mine: { type: 'boolean', description: 'Only tasks you own.' },
        tag: S('Only tasks with this tag.'),
      },
    },
    run(a) {
      const s = store();
      if (!s.exists) return `dolly not initialized in ${s.project}. Run \`dolly init\` there (store would be ${s.root}).`;
      const report = s.loadTasksReport();
      let tasks = report.tasks;
      if (a.status) tasks = tasks.filter((t) => t.meta.status === a.status);
      if (a.mine) {
        const me = new Set(handlesOf(s.config, s.user));
        tasks = tasks.filter((t) => me.has(t.meta.owner));
      }
      if (a.tag) tasks = tasks.filter((t) => t.meta.tags.includes(a.tag));
      // the task `dolly_context` takes for "current": same conversation, same
      // owner, whatever the filters — the board named another one before
      const active = currentTask(report.tasks, s.config, { session: currentSessionId(), user: s.user });
      const board = renderBoard(s, tasks, report.broken);
      return `${board}\n\nactive task: ${active ? `${active.meta.id} ${active.meta.slug}` : 'none'}`;
    },
  },
  {
    name: 'dolly_context',
    description: "Rehydrate a task before editing its code: spec, criteria, log, recent steps' full context, project brief, related tasks.",
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT,
        ref: REF,
        steps: { type: 'number', description: 'Recent steps in full. Default 3, 0 = all.' },
        brief: { type: 'boolean', description: 'Short read: no step bodies, no full spec.' },
      },
    },
    run(a) {
      const { s, t, note } = open(a.ref ?? 'current');
      // the store is what adds the project brief, related tasks and file list —
      // omitting it made the recommended integration the impoverished one
      // the default read fits a budget; an explicit step count asked for more
      return note + renderContext(t, { steps: a.steps ?? 3, brief: Boolean(a.brief), store: s, budget: a.steps === undefined ? CONTEXT_BUDGET : undefined });
    },
  },
  {
    name: 'dolly_task_new',
    description: 'Create a task for small, understood work. A feature that needs an interview: dolly_plan action start.',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT,
        title: S('Imperative title.'),
        specShort: S('2-5 line spec.'),
        specFull: S('Full spec markdown.'),
        status: S('Default todo.'),
        tags: SArr('Tags.'),
        criteria: SArr('One criterion per item.'),
      },
      required: ['title'],
    },
    run(a) {
      const s = writable();
      const t = createTask(s, {
        title: a.title,
        status: a.status,
        tags: a.tags,
        specShort: a.specShort,
        specFull: a.specFull,
        criteria: a.criteria,
      });
      return `created ${t.meta.id} "${t.meta.title}" status ${t.meta.status}\ndir ${t.dir}`;
    },
  },
  {
    name: 'dolly_step_add',
    description: 'Log a major step. summary = the outcome (one line in task.md); detail = handoff note for an agent with zero context (context/steps.md).',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT,
        ref: REF,
        summary: S('The outcome, 1-3 lines.'),
        detail: S('Handoff note: decisions, dead ends, next.'),
        files: SArr('Changed files.'),
        autoFiles: { type: 'boolean', description: 'Add changed files from git.' },
        private: { type: 'boolean', description: 'Detail stays on this machine.' },
        status: S('Also move the task here.'),
      },
      required: ['summary'],
    },
    run(a) {
      const { s, t } = open(a.ref ?? 'current', 'write');
      let files: string[] = Array.isArray(a.files) ? a.files : [];
      if (a.autoFiles) {
        files = [
          ...new Set([...files, ...changedFiles(s.project).filter((f) => !f.startsWith('.dolly/'))]),
        ];
      }
      if (a.private && !a.detail) throw new Error('private keeps detail on this machine — pass detail');
      const n = addStep(s, t, {
        summary: a.summary,
        files,
        detail: a.detail,
        status: a.status,
        private: Boolean(a.private),
      });
      return `step ${String(n).padStart(4, '0')} logged on ${t.meta.id} (${files.length} file(s)${a.detail ? ', full context saved' : ', no full context'})`;
    },
  },
  {
    name: 'dolly_spec_update',
    description: "Change a spec. full bumps the version and keeps the old one in context/spec.md; short/criteria replace task.md's. Pass reason.",
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT,
        ref: REF,
        title: S('New title (renames the task dir).'),
        short: S('New 2-5 line summary.'),
        full: S('New full spec; bumps the version.'),
        criteria: SArr('Whole new list; ticks kept for unchanged text.'),
        addCriteria: SArr('Append these instead.'),
        replaceCriteria: { type: 'boolean', description: 'Let criteria drop omitted ones.' },
        reason: S('Why it changed.'),
      },
      required: ['ref'],
    },
    run(a) {
      let { s, t } = open(a.ref, 'write');
      if (a.title) {
        t = retitle(s, t, String(a.title));
        if (!a.short && !a.full && !a.criteria && !a.addCriteria) return `${t.meta.id} retitled "${t.meta.title}"`;
      }
      const v = updateSpec(s, t, {
        short: a.short,
        full: a.full,
        criteria: a.criteria,
        addCriteria: a.addCriteria,
        replaceCriteria: Boolean(a.replaceCriteria),
        reason: a.reason,
      });
      return `spec of ${t.meta.id} now v${v}`;
    },
  },
  {
    name: 'dolly_status_set',
    description: 'Move a task: todo → planning → working → validating → done. Finished = validating; never set done.',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT, ref: REF, status: S('Target status.'), note: S('Why / what to check.') },
      required: ['ref', 'status'],
    },
    run(a) {
      const { s, t } = open(a.ref, 'write');
      const from = t.meta.status;
      setStatus(s, t, a.status, a.note);
      const tail =
        a.status === s.config.reviewStatus ? ' — human review needed, stop work here' : '';
      return `${t.meta.id} ${from} -> ${t.meta.status}${tail}`;
    },
  },
  {
    name: 'dolly_plan',
    description: 'Plan a feature: start, then check (the interview agenda), ask the user, record with set / qa, then finalize into the spec (status todo). Never invent answers.',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT,
        action: { type: 'string', enum: ['start', 'check', 'set', 'qa', 'finalize'] },
        ref: REF,
        title: S('start: feature title.'),
        brief: S("start: the user's words, verbatim."),
        section: S('set: e.g. "Success Criteria".'),
        text: S('set: markdown body.'),
        question: S('qa: what you asked.'),
        answer: S("qa: the user's answer."),
        force: { type: 'boolean', description: 'finalize despite gaps.' },
        short: S('finalize: short spec.'),
        full: S('finalize: full spec.'),
        status: S('finalize: default todo.'),
      },
      required: ['action'],
    },
    run(a) {
      const need = (...keys: string[]) => {
        const missing = keys.filter((k) => a[k] === undefined || a[k] === '');
        if (missing.length) throw new Error(`${a.action} needs ${missing.join(', ')}`);
      };
      if (a.action === 'start') {
        need('title');
        const s = writable();
        const t = startPlan(s, a.title, a.brief ?? '');
        const agenda = s.config.planSections.map((n) => `- ${n}: ${PLAN_PROMPTS[n] ?? ''}`).join('\n');
        return `created ${t.meta.id} "${t.meta.title}" status planning\nplan: ${t.dir}/context/plan.md\n\nInterview agenda — ask the user about each, do not invent answers:\n${agenda}`;
      }
      const { s, t, note } = open(a.ref ?? 'current', a.action === 'check' ? 'read' : 'write');
      if (a.action === 'check') return note + describeCheck(checkPlan(s, t));
      if (a.action === 'set') {
        need('section', 'text');
        setPlanSection(s, t, a.section, a.text);
        return `plan ${t.meta.id} "${a.section}" updated.\n${describeCheck(checkPlan(s, t))}`;
      }
      if (a.action === 'qa') {
        need('question', 'answer');
        addPlanQA(s, t, a.question, a.answer);
        return `Q&A recorded on ${t.meta.id}`;
      }
      const c = finalizePlan(s, t, { force: Boolean(a.force), short: a.short, full: a.full, nextStatus: a.status });
      if (!c.ok) return `finalize blocked.\n${describeCheck(c)}\n\nAnswer these with the user, or pass force=true.`;
      return `plan ${t.meta.id} finalized · spec v${t.meta.spec_version} · status ${t.meta.status}`;
    },
  },
  {
    name: 'dolly_project',
    description: 'Repo brief: what is true about this codebase. Read before deciding; section+text records a durable fact.',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT,
        section: S('Overview, Architecture, Conventions, Invariants or Glossary.'),
        text: S('Markdown body. Omit both to read.'),
      },
    },
    run(a) {
      const s = store();
      if (!s.exists) return `dolly not initialized in ${s.project}.`;
      if (a.section && a.text) {
        ensureProject(s);
        setProjectSection(s, a.section, a.text);
        const st = projectStatus(s);
        return `project brief "${a.section}" updated.${st.missing.length ? ` Still unfilled: ${st.missing.join(', ')}.` : ''}`;
      }
      const st = projectStatus(s);
      const maps = codeMapLine(s.project);
      const digest = projectDigest(s);
      const out: string[] = [];
      out.push(digest || 'The project brief is empty. Fill it as you learn about this repo.');
      if (st.missing.length) {
        out.push('', `unfilled sections: ${st.missing.map((m) => `${m} (${st.prompts[m]})`).join(' · ')}`);
      }
      if (maps) out.push('', `code map available — use it before grepping:\n${maps}`);
      return out.join('\n');
    },
  },
  {
    name: 'dolly_why',
    description: 'Who changed these files and what they concluded: tasks ranked by shared rare files, commits, prose (one file: its story). Call before changing shared code.',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT, files: SArr('Paths you are about to touch.') },
      required: ['files'],
    },
    run(a) {
      const s = store();
      if (!s.exists) return `dolly not initialized in ${s.project}.`;
      const files: string[] = a.files;
      // an MCP server's own cwd says nothing about where the agent stands: paths are the project's
      if (files.length === 1) return renderWhy(why(s, files[0], s.project));
      const reports = files.map((f) => why(s, f, s.project));
      return renderWhyMany(reports, relatedByFiles(s, reports.flatMap((r) => [r.file, ...r.renamedFrom])));
    },
  },
  {
    name: 'dolly_recall',
    description: 'Search notes, specs, plan answers, dreams, the brief by words: ranked hits with path:line. Use before re-deciding.',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT,
        query: S('Words, or "a phrase".'),
        kind: SArr('task|log|step|spec|plan|dream|project|decision'),
        status: S('Task status.'),
        since: S('30d, 2w, 6m, YYYY-MM-DD.'),
        task: S('One task (ref).'),
        limit: { type: 'number', description: 'Max hits (8).' },
        allProjects: { type: 'boolean', description: 'All known stores.' },
      },
      required: ['query'],
    },
    run(a) {
      const s = store();
      if (!s.exists && !a.allProjects) return `dolly not initialized in ${s.project}.`;
      const { stores, skipped } = a.allProjects ? knownStores(s.exists ? s : null) : { stores: [s], skipped: [] };
      const res = recall(stores, String(a.query ?? ''), {
        kinds: Array.isArray(a.kind) ? a.kind : undefined,
        status: a.status,
        since: a.since ? parseSince(a.since) : undefined,
        taskId: a.task ? s.resolve(a.task).meta.id : undefined,
        limit: a.limit ?? 8,
      });
      res.skipped.push(...skipped);
      return renderRecall(String(a.query ?? ''), res, { cap: a.limit ? undefined : 3000, multi: Boolean(a.allProjects) });
    },
  },
  {
    name: 'dolly_compact',
    description: 'Roll a long task\'s old step bodies into one note you write. save=false: material; save+text+through: store. Nothing deleted.',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT,
        ref: REF,
        keep: { type: 'number', description: 'Bodies kept in full (3).' },
        through: S('Last step rolled up.'),
        save: { type: 'boolean' },
        text: S('Your rollup.'),
      },
    },
    run(a) {
      const { s, t, note } = open(a.ref ?? 'current', a.save ? 'write' : 'read');
      // "your step 13", as the save will read it
      if (!a.save) return note + rollupMaterial(planCompaction(t, { keep: a.keep, through: a.through, user: handlesOf(s.config, s.user) }));
      if (!a.through) throw new Error('save needs through: the step the material printed');
      const { n, plan } = saveRollup(s, t, String(a.text ?? ''), { keep: a.keep, through: a.through });
      return `rollup ${String(n).padStart(4, '0')} on ${t.meta.id} covers steps ${plan.from}–${plan.through.replace(/-.*$/, '')}`;
    },
  },
  {
    name: 'dolly_dream',
    description: 'Consolidate work since the last dream. save=false: material + rules (large: a subagent if you can); save+text+through: store it. Lessons append to the brief; other brief edits are proposals.',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT,
        week: S('YYYY-Www: roll up that week\'s day dreams.'),
        since: S('Window start: 3d, 12h, a date.'),
        through: S('Stamp the material printed.'),
        save: { type: 'boolean' },
        text: S('Your dream.'),
      },
    },
    run(a) {
      const s = store();
      if (!s.exists) throw new Error(`dolly not initialized in ${s.project} — run \`dolly init\` there`);
      if (!a.save) return (a.week ? weekMaterial(s, a.week) : dayMaterial(s, { since: a.since })).text;
      const r = saveDream(s, String(a.text ?? ''), { through: String(a.through ?? ''), week: a.week });
      const out = [`dream saved → ${r.file}`];
      if (r.lessons.length) out.push(`lessons appended to the brief: ${r.lessons.map((l) => `\n- ${l}`).join('')}`);
      if (r.proposals.length) out.push(`proposed brief edits, NOT applied — show the user: ${r.proposals.map((l) => `\n- ${l}`).join('')}`);
      if (r.lessonsTotal > LESSONS_SOFT_CAP) out.push(`the brief's Lessons has ${r.lessonsTotal} bullets — tell the user it needs merging`);
      return out.join('\n');
    },
  },
  {
    name: 'dolly_reindex',
    description: 'Adopt a conversation in flight: apply=false digests its transcript, apply=true imports one step per turn (idempotent). Then replace the imported spec.',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT,
        apply: { type: 'boolean', description: 'Import; else digest only.' },
        into: S('Task ref to import into.'),
        session: S('Session id/prefix; default live.'),
        file: S('A .jsonl transcript.'),
        allTurns: { type: 'boolean', description: 'Keep tool-less turns as steps.' },
        limit: { type: 'number', description: 'Last N turns.' },
        rebuild: { type: 'boolean', description: 'Re-import this session.' },
        title: S('New task title.'),
        status: S('Default working.'),
      },
    },
    run(a) {
      const s = store();
      const opts: ReindexOpts = {
        session: a.session,
        file: a.file,
        allTurns: Boolean(a.allTurns),
        limit: a.limit,
        into: a.into,
        title: a.title,
        status: a.status,
        rebuild: Boolean(a.rebuild),
        includeThinking: s.config.reindex.includeThinking,
      };
      const transcript = loadTranscript(s.project, opts);
      const segments = selectSegments(transcript, opts);

      if (!a.apply) {
        let target: Task | null = null;
        if (s.exists) {
          try {
            target = s.resolve(opts.into ?? 'current');
          } catch {
            target = null;
          }
        }
        return renderDigest(transcript, segments, target ? importedTurns(target) : new Set(), target);
      }
      s.init();
      const res = applyReindex(s, transcript, opts);
      return [
        `${res.created ? 'created' : 'updated'} ${res.task.meta.id} "${res.task.meta.title}" (${res.task.meta.status})`,
        `imported ${res.imported} step(s) from session ${transcript.sessionId.slice(0, 8)}${res.skipped ? `, skipped ${res.skipped} already present` : ''}${res.rebuilt ? `, dropped ${res.rebuilt} for rebuild` : ''}`,
        '',
        'The spec is a mechanical import of the raw requests. Replace it now with dolly_spec_update — write the spec from your own understanding of the conversation, and set reason to "reindexed from session ' +
          transcript.sessionId.slice(0, 8) +
          '".',
      ].join('\n');
    },
  },
];

function describeCheck(c: ReturnType<typeof checkPlan>): string {
  if (c.ok) return 'plan complete — ready for dolly_plan action finalize';
  const out: string[] = [];
  if (c.missing.length) {
    out.push('unfilled sections:');
    for (const m of c.missing) out.push(`- ${m}: ${c.prompts[m] ?? ''}`);
  }
  if (c.openQuestions.length) {
    out.push('open questions (ask the user):');
    for (const q of c.openQuestions) out.push(`- ${q}`);
  }
  return out.join('\n');
}

/** does this call write? Per call, like the CLI: reading the brief is not writing it */
function writesStore(tool: string, a: Json): boolean {
  switch (tool) {
    case 'dolly_project':
      return Boolean(a.section && a.text);
    case 'dolly_reindex':
      return Boolean(a.apply);
    case 'dolly_compact': case 'dolly_dream':
      return Boolean(a.save);
    case 'dolly_plan':
      return a.action !== 'check';
    case 'dolly_task_new': case 'dolly_step_add': case 'dolly_spec_update': case 'dolly_status_set':
      return true;
    default:
      return false;
  }
}

/**
 * Same rule as the CLI: a store written by a newer dolly refuses writes,
 * lossless migrations apply without being asked, and risky ones only warn.
 * Returns an error to send instead of running, or a note to append.
 */
function guardVersion(s: Store, tool: string, a: Json): { error?: string; note?: string } {
  if (!s.exists) return {};
  const state = versionState(s);
  if (state.newer) {
    return writesStore(tool, a)
      ? { error: `error: this store is at schema version ${state.store} but this dolly understands ${state.code}. It was written by a newer dolly — upgrade dolly before writing to it.` }
      : {};
  }
  const held = maybeAutoMigrate(s).filter((x) => x.kind === 'held');
  const risky = versionState(new Store({ root: s.root, kind: s.kind, project: s.project })).unsafePending;
  const orphan = legacyOrphan(s);
  // the CLI says this on stderr; a model on MCP would never hear it
  let clash: ReturnType<typeof storeConflict> = null;
  try {
    clash = storeConflict(locateStore(s.project));
  } catch {
    /* a note must never be the reason a call fails */
  }
  const notes = [
    ...(clash ? [`this repo has a .dolly/ but the user chose a private store (${clash.recorded.store}) — ask them to run \`dolly init\` to pick one before writing here`] : []),
    ...(risky.length ? [`${risky.length} migration(s) wait for \`dolly migrate\` in a terminal: ${risky.map((r) => r.migration.name).join('; ')}`] : []),
    ...(orphan ? [orphan] : []),
    // a rendering holding text its record does not: the agent may be the one to record it
    ...held.map((h) => `${h.task}: ${h.detail}`),
  ];
  return notes.length ? { note: `note: ${notes.join(' · ')}` } : {};
}

/**
 * Check arguments against the tool's own schema before running it: a missing
 * required field otherwise surfaced as "Cannot read properties of undefined".
 */
function badArgs(tool: Tool, a: Json): string | null {
  const props: Json = tool.inputSchema.properties ?? {};
  for (const key of tool.inputSchema.required ?? []) {
    if (a[key] === undefined || a[key] === null || a[key] === '') return `missing required argument "${key}"`;
  }
  for (const [key, value] of Object.entries(a)) {
    const want = props[key]?.type;
    if (!want || value === undefined || value === null) continue;
    const ok =
      want === 'array'
        ? Array.isArray(value) && value.every((x) => typeof x === (props[key].items?.type ?? 'string'))
        : typeof value === want;
    if (!ok) return `argument "${key}" must be ${want === 'array' ? `an array of ${props[key].items?.type ?? 'string'}s` : `a ${want}`}`;
    const allowed: unknown[] | undefined = props[key].enum;
    if (allowed && !allowed.includes(value)) return `argument "${key}" must be one of ${allowed.join(', ')}`;
  }
  return null;
}

/* ------------------------------ JSON-RPC loop ----------------------------- */

const text = (t: string, isError = false): Json => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

function callTool(params: Json): Json {
  const name = params?.name;
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new RpcError(-32602, `unknown tool: ${name}`);
  const a: Json = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
  const bad = badArgs(tool, a);
  if (bad) return text(`error: ${bad}`, true);
  try {
    current = resolveWhere(a);
  } catch (err) {
    return text(`error: ${(err as Error).message}`, true);
  }
  try {
    const s0 = current.store;
    const guard = guardVersion(s0, name, a);
    if (guard.error) return text(guard.error, true);
    // whoever speaks MCP is a program: closing a task is a person's call
    // (only on writes: `status` is a filter on the board and in recall)
    if (writesStore(name, a) && s0.exists && a.status === s0.config.doneStatus) {
      return text(`error: agents never set ${a.status} — hand over with status ${s0.config.reviewStatus} and a note on what to check; a human closes it with \`dolly review\``, true);
    }
    // same rule as the CLI: a write holds the store lock for the whole call
    const out = writesStore(name, a) && s0.exists ? withStoreLock(s0.root, name, () => tool.run(a)) : tool.run(a);
    return text(guard.note ? `${out}\n\n${guard.note}` : out);
  } catch (err) {
    return text(`error: ${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    current = null;
  }
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** the reply to one request (null for a notification), never thrown */
function reply(msg: Json, inBatch = false): Json | null {
  const { id, method, params } = msg;
  const notification = id === undefined;
  if (typeof method !== 'string' || (id !== undefined && typeof id !== 'string' && typeof id !== 'number')) {
    const echo = typeof id === 'string' || typeof id === 'number' ? id : null;
    return notification ? null : { jsonrpc: '2.0', id: echo, error: { code: -32600, message: 'invalid request' } };
  }
  try {
    const value = dispatch(method, params, inBatch);
    // a notification gets no reply of any kind — not a result, not an error
    if (notification) return null;
    return { jsonrpc: '2.0', id, result: value };
  } catch (err) {
    if (notification) return null;
    const e = err instanceof RpcError ? err : new RpcError(-32603, err instanceof Error ? err.message : String(err));
    return { jsonrpc: '2.0', id, error: { code: e.code, message: e.message } };
  }
}

function dispatch(method: string, params: Json | undefined, inBatch: boolean): Json {
  switch (method) {
    case 'initialize': {
      if (inBatch) throw new RpcError(-32600, 'initialize must not be part of a JSON-RPC batch');
      const requested = params?.protocolVersion;
      session.protocol = typeof requested === 'string' && SUPPORTED.has(requested) ? requested : PROTOCOL;
      session.roots = Boolean(params?.capabilities?.roots);
      session.rootsWhy = session.roots ? 'the client has not listed its roots yet' : 'the client did not offer roots';
      return {
        protocolVersion: session.protocol,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER,
        instructions:
          'dolly keeps task memory in .dolly/. Call dolly_board then dolly_context before coding; dolly_recall before re-deciding anything. Log every major step with dolly_step_add. Plan features with dolly_plan: start -> check -> ask the user -> set/qa -> finalize. A ref is an 8-char id, slug, exact title, a word only one title has, or "current" (the default); writes refuse a fuzzy guess. project (any tool): the repo\'s absolute path, when the client has several roots.',
      };
    }
    case 'notifications/initialized':
      session.initialized = true;
      if (session.roots) askRoots();
      return {};
    case 'notifications/roots/list_changed':
      if (session.roots) askRoots();
      return {};
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) };
    case 'tools/call':
      return callTool(params ?? {});
    case 'resources/list':
      return { resources: [] };
    case 'prompts/list':
      return { prompts: [] };
    default:
      throw new RpcError(-32601, `method not found: ${method}`);
  }
}

/* ------------------------------ server → client --------------------------- */

let nextId = 0;
const pending = new Map<string, (msg: Json) => void>();

function send(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

/**
 * Ask the client for its roots. Tool calls wait for the answer (at most
 * ROOTS_WAIT_MS): resolving a store from the server's cwd while the real
 * answer is on its way would write to the wrong project.
 */
let latestAsk = '';

function askRoots(): void {
  const id = `dolly-roots-${++nextId}`;
  latestAsk = id;
  let settle!: () => void;
  session.waiting = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const wait = session.waiting;
  const done = (why: string | null, dirs: { dir: string; name: string | null }[] | null) => {
    if (!pending.has(id)) return;
    pending.delete(id);
    clearTimeout(timer);
    // an answer to an older question, overtaken by a list_changed, is stale
    if (id === latestAsk) {
      session.rootDirs = dirs;
      session.rootsWhy = why;
    }
    if (session.waiting === wait) session.waiting = null;
    settle();
  };
  const timer = setTimeout(() => done('the client did not answer roots/list', null), ROOTS_WAIT_MS);
  timer.unref();
  pending.set(id, (msg) => {
    if (msg.error) return done(`roots/list failed: ${String(msg.error?.message ?? msg.error?.code)}`, null);
    const list: unknown[] = Array.isArray(msg.result?.roots) ? msg.result.roots : [];
    const dirs: { dir: string; name: string | null }[] = [];
    for (const r of list) {
      const uri = (r as Json)?.uri;
      if (typeof uri !== 'string' || !/^file:\/\//i.test(uri)) continue;
      try {
        dirs.push({ dir: path.resolve(fileURLToPath(uri)), name: typeof (r as Json).name === 'string' ? (r as Json).name : null });
      } catch {
        /* not a local path */
      }
    }
    done(dirs.length ? null : 'the client listed no file:// roots', dirs);
  });
  send({ jsonrpc: '2.0', id, method: 'roots/list' });
}

/** the client gave up on everything we asked: stdin closed */
function abandonAsks(): void {
  for (const [id, fn] of [...pending]) fn({ id, error: { message: 'the client closed the connection' } });
}

/** a response to something this server asked (roots/list); never answered */
function isResponse(m: unknown): m is Json {
  return Boolean(m && typeof m === 'object' && !Array.isArray(m) && !('method' in (m as Json)) && 'id' in (m as Json) && ('result' in (m as Json) || 'error' in (m as Json)));
}

function onResponse(m: Json): void {
  // one we did not ask, or already timed out: silence, as for any response
  pending.get(String(m.id))?.(m);
}

const needsStore = (m: unknown) => Boolean(m && typeof m === 'object' && (Array.isArray(m) ? m.some(needsStore) : (m as Json).method === 'tools/call'));

function handleOne(m: unknown): void {
  // valid JSON is not yet a request: `null`, a number or a string crashed
  // the server when the catch read `.id` off it
  if (!m || typeof m !== 'object') {
    send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } });
    return;
  }
  if (Array.isArray(m)) return handleBatch(m);
  forgetRunMemo();
  const r = reply(m as Json);
  if (r) send(r);
}

/**
 * A JSON-RPC batch: answered as one array (of the requests' replies only) in
 * the revision that has batches; elsewhere refused as a whole, as 2025-06-18
 * and later expect.
 */
function handleBatch(list: unknown[]): void {
  if (!session.protocol || !BATCHING.has(session.protocol)) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: `JSON-RPC batches are not part of MCP ${session.protocol ?? 'before initialize'} — send one message per line` } });
    return;
  }
  if (!list.length) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request: empty batch' } });
    return;
  }
  const out: Json[] = [];
  for (const m of list) {
    if (isResponse(m)) {
      onResponse(m);
      continue;
    }
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
      out.push({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } });
      continue;
    }
    forgetRunMemo();
    const r = reply(m as Json, true);
    if (r) out.push(r);
  }
  if (out.length) send(out);
}

export function runMcpServer(): Promise<void> {
  // this process outlives the conversation that started it (/clear, resume):
  // the session its env names goes stale, the harness's record does not
  preferHarnessSession();
  // each request is one command: what it derives is shared within it, and
  // forgotten before the next — another process may have written in between
  enableRunMemo({ oneShot: false });
  return new Promise((resolve) => {
    let buf = '';
    let ended = false;
    let pumping = false;
    const queue: unknown[] = [];
    // one request at a time, in order; a tool call first waits for roots the
    // client is still sending. Responses skip the queue: the answer a waiting
    // call needs must not wait behind it.
    const pump = async () => {
      if (pumping) return;
      pumping = true;
      while (queue.length) {
        const m = queue.shift();
        if (session.waiting && needsStore(m)) await session.waiting;
        try {
          handleOne(m);
        } catch (err) {
          // one bad message must not stop the loop for every one after it
          const id = m && typeof m === 'object' && !Array.isArray(m) ? (m as Json).id : undefined;
          if (typeof id === 'string' || typeof id === 'number') send({ jsonrpc: '2.0', id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } });
        }
      }
      pumping = false;
      if (ended) resolve();
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
          continue;
        }
        if (isResponse(msg)) onResponse(msg);
        else {
          queue.push(msg);
          void pump();
        }
      }
    });
    process.stdin.on('end', () => {
      ended = true;
      abandonAsks();
      if (!pumping) resolve();
    });
    process.stdin.resume();
  });
}
