/**
 * What every command module needs to talk to a person: exiting with a message,
 * JSON output, opening the store, reading text flags, resolving refs, and the
 * done guard.
 *
 * Command modules import from here, never from `cli.ts` — that file is the bin
 * entry and runs `main()` when it is loaded, so importing it from a command (or
 * a test) would run the CLI.
 */
import { str, type Args } from '../core/args.js';
import { exists, readStdin, readTextOr } from '../core/fsx.js';
import { color, printable } from '../core/render.js';
import { similarTasks } from '../core/recall.js';
import { latestOutcome, overlappingTasks } from '../core/related.js';
import { Store, AmbiguousRef, LooseRef, type RefMode } from '../core/store.js';
import { criteria, logSection, shortSpec } from '../core/task.js';
import type { Task } from '../core/types.js';
import { notAHuman } from '../core/tty.js';
import { PromptCancelled, filterSelect, stdioTerm } from '../prompt.js';

/** a `fail()` inside a hook or the statusline: thrown to their catch-all, never an exit */
export class Failed extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'Failed';
  }
}

let failThrows = false;

/**
 * Inside a hook or the statusline, `fail()` throws {@link Failed} instead of
 * exiting 1: `process.exit` went straight past the hook's catch-all, so one
 * code path calling `fail` failed the host's turn or garbled its prompt line.
 */
export function failByThrowing(): void {
  failThrows = true;
}

export function fail(msg: string): never {
  if (failThrows) throw new Failed(msg);
  process.stderr.write(`dolly: ${msg}\n`);
  process.exit(1);
}

/**
 * Agents hand over at `validating`; only a person closes a task. The rule was
 * prose in the instructions while `review` already refused under an agent —
 * `status <ref> done` from inside one went straight through, even from todo.
 */
export function guardDone(store: Store, status: string | undefined): void {
  if (!status || status !== store.config.doneStatus) return;
  const why = notAHuman();
  if (!why) return;
  fail(
    `only a person closes a task (${why}). Hand over with \`dolly status <ref> ${store.config.reviewStatus} --note "<what to check>"\`; ` +
      `the human runs \`dolly review\`, or \`dolly status <ref> ${status}\` in their own terminal.`,
  );
}

export function openStore(requireInit = true): Store {
  const store = Store.open();
  if (requireInit && !store.exists) {
    fail(`no store found — run \`dolly init\` (would create ${store.root})`);
  }
  return store;
}

/**
 * Text from an inline flag (--text/--short/--detail) or a file flag. `-` for
 * either reads stdin. Stdin is read ONLY on an explicit `-`: reading it whenever
 * it was not a TTY swallowed the rest of a `while read` loop into one step, and
 * hung under a parent that holds stdin open.
 */
export function textFrom(args: Args, keys: { inline?: string; file?: string }): string | undefined {
  if (keys.inline) {
    const v = str(args, keys.inline);
    if (v === '-') return readStdin();
    if (v !== undefined) return v;
  }
  if (keys.file) {
    const f = str(args, keys.file);
    if (f === '-') return readStdin();
    if (f) {
      if (!exists(f)) fail(`file not found: ${f}`);
      return readTextOr(f);
    }
  }
  return undefined;
}

/**
 * The ref of a command that takes nothing else: every remaining word, so
 * `dolly continue oauth login` means the task titled like that. Empty means
 * the current task — what an empty $ARGUMENTS in a slash command produces.
 */
export function refArg(args: Args): string {
  return args.positional.slice(1).join(' ').trim() || 'current';
}

export function jsonOut(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

/**
 * Resolve a ref from the command line, with a face when it is ambiguous:
 * several matches open the type-to-filter picker in a TTY, or print a numbered
 * list and stop in a script. Exact ids/hashes/slugs never reach this path.
 *
 * `write`: the command is about to change the task, so a ref that only
 * resembles one (see Store.resolveMatch) is refused off a terminal and
 * confirmed through the picker on one. A read takes the guess and says which
 * task it took.
 */
export async function resolveRef(store: Store, ref: string, mode: RefMode = 'read'): Promise<Task> {
  try {
    const { task, match } = store.resolveMatch(ref, mode);
    if (match === 'closest') {
      process.stderr.write(
        color.dim(`dolly: "${printable(ref)}" → ${task.meta.id} ${printable(task.meta.title)} (closest match — name it by id to be sure)\n`),
      );
    }
    return task;
  } catch (err) {
    const loose = err instanceof LooseRef;
    if (!(err instanceof AmbiguousRef) && !loose) throw err;
    if (!loose && err.candidates.length <= 1) throw err;
    const choices = err.candidates.map((t) => ({
      value: t,
      label: `${t.meta.id} ${printable(t.meta.title)}`,
      hint: printable(t.meta.status),
    }));
    // a person at a terminal, both ends: a picker needs somewhere to draw AND
    // someone to answer. stdout alone is not enough — `dolly context x < /dev/null`
    // would open a prompt nobody can ever reach the end of — and an agent
    // whose shell has a PTY can neither answer one nor confirm a guess about
    // which task to write to.
    if (notAHuman()) {
      if (loose) fail((err as Error).message);
      process.stderr.write(`${color.red(`ambiguous ref "${printable(ref)}"`)} — candidates:\n`);
      for (const c of choices) process.stderr.write(`  ${c.label}  (${c.hint})\n`);
      fail('disambiguate by id/hash, or run from an interactive terminal');
    }
    const term = stdioTerm();
    try {
      const question = loose ? `"${printable(ref)}" does not name a task exactly — which one did you mean?` : `Which task is "${printable(ref)}"?`;
      return await filterSelect(term, { question, choices, initial: loose ? '' : ref });
    } catch (e) {
      if (e instanceof PromptCancelled) fail('cancelled');
      throw e;
    } finally {
      term.close();
    }
  }
}

export function taskJson(task: Task): Record<string, unknown> {
  return {
    ...task.meta,
    dir: task.dir,
    rel: task.rel,
    spec_short: shortSpec(task),
    criteria: criteria(task),
    log: logSection(task),
  };
}

/**
 * A new task in a repo with history is usually adjacent to an old one. Word
 * overlap is a weak signal, so this only points — it never blocks.
 */
export function warnOverlap(store: Store, title: string): void {
  if (!store.exists) return;
  const hits = overlappingTasks(store, title);
  // a task can cover the same ground under a different title: its notes say so
  for (const s of similarTasks(store, title)) {
    if (hits.length >= 5 || hits.some((h) => h.task.meta.id === s.task.meta.id)) continue;
    hits.push({ task: s.task, words: s.words, outcome: latestOutcome(s.task, 120) });
  }
  if (!hits.length) return;
  process.stderr.write(
    color.yellow(`dolly: ${hits.length} existing task(s) may already cover this — check before duplicating\n`),
  );
  for (const h of hits) {
    process.stderr.write(
      `  ${h.task.meta.id} ${h.task.meta.title} (${h.task.meta.status}) ${color.dim(`· shares: ${h.words.join(', ')}`)}\n` +
        `    ${color.dim(h.outcome)}\n`,
    );
  }
}
