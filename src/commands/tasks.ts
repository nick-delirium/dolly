/**
 * The task itself: list it (`board`), read it (`context`), create it (`new`),
 * log on it (`step`), change its spec or title (`spec`), move it (`status`),
 * and close it as a human (`review`).
 */
import { bool, list, num, repeated, str, type Args } from '../core/args.js';
import { changedFiles } from '../core/git.js';
import { handlesOf } from '../core/identity.js';
import { readPlan } from '../core/plan.js';
import { CONTEXT_BUDGET, color, printableLine, renderBoard, renderContext } from '../core/render.js';
import { currentSessionId } from '../core/session.js';
import { currentTask } from '../core/store.js';
import path from 'node:path';
import { addStep, assertStatus, createTask, fullSpec, privateNotesFile, retitle, setStatus, typedFile, updateSpec } from '../core/task.js';
import type { Status } from '../core/types.js';
import { notAHuman } from '../core/tty.js';
import { PromptCancelled, stdioTerm } from '../prompt.js';
import { runReview, storeOpener } from '../review.js';
import {
  fail,
  guardDone,
  jsonOut,
  openStore,
  refArg,
  resolveRef,
  taskJson,
  textFrom,
  warnOverlap,
} from './shared.js';

export function cmdBoard(args: Args): void {
  const store = openStore();
  // `--all` is still accepted and still documented, but it no longer selects
  // anything: with archiving gone, every task is already on the board.
  const report = store.loadTasksReport();
  let tasks = report.tasks;
  const status = str(args, 'status');
  if (status) tasks = tasks.filter((t) => t.meta.status === status);
  if (bool(args, 'mine')) {
    const me = new Set(handlesOf(store.config, store.user));
    tasks = tasks.filter((t) => me.has(t.meta.owner));
  }
  const tag = str(args, 'tag');
  if (tag) tasks = tasks.filter((t) => t.meta.tags.includes(tag));

  if (bool(args, 'json')) {
    jsonOut({
      store: store.root,
      user: store.user,
      // what `dolly context` takes for current: this conversation's, then
      // yours — and from every task, whatever the filters
      current: currentTask(report.tasks, store.config, { session: currentSessionId(), user: store.user })?.meta.id ?? null,
      tasks: tasks.map(taskJson),
      broken: report.broken.map((b) => ({ dir: b.rel, reason: b.reason })),
    });
    return;
  }
  process.stdout.write(`${renderBoard(store, tasks, report.broken)}\n`);
}

export async function cmdContext(args: Args): Promise<void> {
  const store = openStore();
  // no ref means current: empty $ARGUMENTS in a slash command lands on the active task
  const task = await resolveRef(store, refArg(args));
  const brief = bool(args, 'brief');
  // --full (what `show --full` was): every live step body in full
  const asked = bool(args, 'full') || num(args, 'limit') !== undefined || num(args, 'steps') !== undefined;
  const steps = brief ? 0 : bool(args, 'full') ? 0 : (num(args, 'limit') ?? num(args, 'steps') ?? 3);
  // the default read fits a budget; `-n N` and `--full` asked for more on purpose
  const budget = asked ? undefined : CONTEXT_BUDGET;
  if (bool(args, 'json')) {
    jsonOut({
      ...taskJson(task),
      spec_full: fullSpec(task),
      plan: readPlan(task) || null,
      markdown: renderContext(task, { steps, brief, store, budget }),
    });
    return;
  }
  process.stdout.write(`${renderContext(task, { steps, brief, store, budget })}\n`);
}

export function cmdNew(args: Args): void {
  const store = openStore(false);
  const title = args.positional.slice(1).join(' ').trim();
  if (!title) fail('usage: dolly new "<title>"');
  // before init: a typo'd status must not leave a fresh store behind
  const status = str(args, 'status');
  if (status !== undefined) assertStatus(store, status);
  store.init();
  guardDone(store, status);
  const short = textFrom(args, { inline: 'short' });
  const full = textFrom(args, { inline: 'full', file: 'file' });
  warnOverlap(store, title);
  const task = createTask(store, {
    title,
    status: str(args, 'status'),
    tags: list(args, 'tag'),
    specShort: short ?? (full ? full.split('\n').slice(0, 5).join('\n') : undefined),
    specFull: full,
    criteria: repeated(args, 'criteria'),
  });
  if (bool(args, 'json')) return jsonOut(taskJson(task));
  process.stdout.write(`${color.bold(task.meta.id)} ${task.meta.title} → ${task.meta.status}\n`);
  process.stdout.write(`${color.dim(task.dir)}\n`);
}

/** more changed files than one step plausibly touched */
const NOISY_TREE = 30;

export async function cmdStep(args: Args): Promise<void> {
  const store = openStore();
  guardDone(store, str(args, 'status'));
  // with -m, every word is the ref — `dolly step real task one -m x` once
  // resolved on "real" and dropped the rest; without it the words after the
  // ref are the summary
  const withM = args.flags.summary !== undefined;
  const ref = (withM ? args.positional.slice(1).join(' ').trim() : args.positional[1]) || 'current';
  const summary = (withM ? textFrom(args, { inline: 'summary' }) : args.positional.slice(2).join(' '))?.trim();
  if (!summary) fail('usage: dolly step <ref> -m "<summary>"');
  const task = await resolveRef(store, ref, 'write');

  // typed where the command ran: `--files a.ts` in src/ is src/a.ts
  let files = list(args, 'files').map((f) => typedFile(store.project, process.cwd(), f)).filter(Boolean);
  if (bool(args, 'auto-files')) {
    const changed = changedFiles(store.project).filter((f) => !f.startsWith('.dolly/'));
    files = [...new Set([...files, ...changed])];
    // every file recorded here links this task to every other task that
    // touched it — a dirty tree makes the step "related" to half the repo
    if (changed.length > NOISY_TREE) {
      process.stderr.write(
        color.yellow(`dolly: --auto-files picked up ${changed.length} changed files — if this step touched fewer, log it with --files a,b instead\n`),
      );
    }
  }
  const detail = textFrom(args, { inline: 'detail', file: 'detail-file' });
  const priv = bool(args, 'private');
  if (priv && !detail?.trim()) fail('--private keeps the detail note on this machine — pass it with --detail or --detail-file');
  const n = addStep(store, task, {
    summary,
    files,
    detail,
    status: str(args, 'status'),
    private: priv,
  });
  if (bool(args, 'json')) return jsonOut({ task: task.meta.id, step: n, private: priv, ...taskJson(task) });
  const saved = priv
    ? ` · full context kept private in ${path.relative(process.cwd(), privateNotesFile(store, task)) || privateNotesFile(store, task)} (gitignored)`
    : detail
      ? ' · full context saved'
      : ' · no full context (add --detail-file)';
  process.stdout.write(
    `step ${String(n).padStart(4, '0')} logged on ${task.meta.id} ${task.meta.slug}` +
      `${files.length ? color.dim(` · ${files.length} file(s)`) : ''}` +
      `${color.dim(saved)}\n`,
  );
}

export async function cmdSpec(args: Args): Promise<void> {
  const store = openStore();
  // `spec` takes nothing positional but the ref, so every word is part of it
  const ref = args.positional.slice(1).join(' ').trim() || 'current';
  const task = await resolveRef(store, ref, 'write');
  const short = textFrom(args, { inline: 'short', file: 'short-file' });
  const full = textFrom(args, { inline: 'full', file: 'file' });
  const crit = repeated(args, 'criteria');
  const addCrit = repeated(args, 'add-criteria');
  const title = textFrom(args, { inline: 'title' })?.trim();
  if (!short && !full && !crit.length && !addCrit.length && !title) {
    fail('nothing to change — pass --title, --short, --file/--full, --criteria or --add-criteria');
  }
  if (crit.length && addCrit.length) fail('--criteria replaces the list and --add-criteria appends to it — pass one');
  if (bool(args, 'replace-criteria') && !crit.length) fail('--replace-criteria goes with --criteria (the new list)');
  if (title) {
    // the title is part of what a task is: renaming it moves its directory too
    const from = task.meta.title;
    const moved = retitle(store, task, title);
    if (!short && !full && !crit.length && !addCrit.length) {
      if (bool(args, 'json')) return jsonOut(taskJson(moved));
      process.stdout.write(`${moved.meta.id}: "${from}" → "${moved.meta.title}"\n`);
      if (moved.rel !== task.rel) process.stdout.write(`${color.dim(`moved → ${moved.rel}`)}\n`);
      return;
    }
    Object.assign(task, moved);
  }
  let v: number;
  try {
    v = updateSpec(store, task, {
      short,
      full,
      criteria: crit,
      addCriteria: addCrit,
      replaceCriteria: bool(args, 'replace-criteria'),
      reason: textFrom(args, { inline: 'reason' }),
    });
  } catch (err) {
    fail((err as Error).message);
  }
  if (bool(args, 'json')) return jsonOut({ task: task.meta.id, spec_version: v });
  process.stdout.write(
    `spec of ${task.meta.id} now v${v}` +
      (full ? ` ${color.dim('· previous version kept in context/spec.md')}` : ` ${color.dim(`· ${[short && 'short spec', (crit.length || addCrit.length) && 'criteria'].filter(Boolean).join(' + ')} only, no version bump`)}`) +
      '\n',
  );
}

export async function cmdStatus(args: Args): Promise<void> {
  const store = openStore();
  // the status is the LAST word and the ref everything before it: a slash
  // command hands over a multi-word ref, and `status real task one validating`
  // read "task" as the status. A lone known status means "the current task"
  // (the shape the generated slash-commands produce when $ARGUMENTS is empty).
  const words = args.positional.slice(1);
  const status = words[words.length - 1];
  const ref = words.length === 1 ? 'current' : words.slice(0, -1).join(' ').trim();
  const usage = `usage: dolly status <ref> <${store.config.statuses.join('|')}> [--note t]`;
  if (!status) fail(usage);
  if (!store.config.statuses.includes(status as Status)) {
    fail(`unknown status "${printableLine(status, 40)}" — allowed: ${store.config.statuses.join(', ')}\n${usage}`);
  }
  guardDone(store, status);
  const note = textFrom(args, { inline: 'note' });
  const task = await resolveRef(store, ref, 'write');
  const from = task.meta.status;
  setStatus(store, task, status, note);
  if (bool(args, 'json')) return jsonOut(taskJson(task));
  process.stdout.write(`${task.meta.id} ${from} → ${task.meta.status}\n`);
  if (status === store.config.reviewStatus) {
    process.stdout.write(color.yellow('human review needed — agent should stop here\n'));
  }
}

export async function cmdReview(args: Args): Promise<void> {
  // closing a task is the one thing an agent may never do; this is how a
  // human does it, so an agent gets a refusal, not a prompt it cannot answer
  const why = notAHuman();
  if (why) {
    fail(
      `dolly review is for a human at a terminal (${why}). Agents hand work over with ` +
        '`dolly status <ref> validating --note "<what to check>"` and stop there.',
    );
  }
  const store = openStore();
  const status = str(args, 'status');
  if (status && !store.config.statuses.includes(status)) fail(`unknown status "${status}" — allowed: ${store.config.statuses.join(', ')}`);
  const ref = args.positional.slice(1).join(' ').trim();
  const only = ref ? (await resolveRef(store, ref, 'write')).meta.id : undefined;
  const term = stdioTerm();
  try {
    const r = await runReview({ term, open: storeOpener(), only, status });
    const parts = [
      `${r.done.length} done`,
      `${r.back.length} sent back`,
      `${r.skipped.length} skipped`,
      `${r.ticked} criteria changed`,
    ];
    process.stdout.write(`\n${color.green('✓')} review: ${parts.join(' · ')}\n`);
  } catch (err) {
    if (err instanceof PromptCancelled) {
      process.stdout.write('\nreview cancelled — every action already taken is saved\n');
      return;
    }
    throw err;
  } finally {
    term.close();
  }
}
