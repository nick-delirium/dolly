#!/usr/bin/env node
/**
 * The bin entry: which commands exist and which flags each one takes (`FLAGS`),
 * the order every invocation goes through — hooks first inside their own
 * catch-all, then the version gate and auto-migration, the store-conflict
 * warning, the update notice, the write lock — and dispatch. The commands
 * themselves live in `commands/`, grouped by area.
 */
import { ArgError, bool, parseArgs, type Args, type FlagSpec } from './core/args.js';
import { primeStdin, primeStdinWithin, writeGeneration } from './core/fsx.js';
import { withStoreLockAsync, withStoreLockOr } from './core/lock.js';
import { VERSION } from './core/pkg.js';
import { color } from './core/render.js';
import { HOOK_STDIN_MS, enableRunMemo, lockWait, spend, startBudget } from './core/run.js';
import { Store, locateStore, storeConflict } from './core/store.js';
import { runUpdateCheck, updateNotice } from './core/update.js';
import { runMcpServer } from './mcp.js';
import { legacyOrphan, maybeAutoMigrate, versionState } from './migrate.js';
import { cmdContinue, cmdReindex } from './commands/conversation.js';
import { cmdCompact, cmdDream, cmdProject } from './commands/curate.js';
import { HELP, cmdGuide } from './commands/help.js';
import { cmdDoctor } from './commands/doctor.js';
import { cmdHook, cmdStatusline } from './commands/hooks.js';
import { cmdConfig, cmdMigrate, cmdProjects, cmdUpdate, cmdWhoami } from './commands/maintenance.js';
import { cmdPlan } from './commands/plan.js';
import { cmdPr } from './commands/pr.js';
import { cmdRecall, cmdWhy } from './commands/recall.js';
import { cmdInit, cmdInstall, cmdUninstall } from './commands/setup.js';
import { Failed, fail, failByThrowing } from './commands/shared.js';
import { cmdBoard, cmdContext, cmdNew, cmdReview, cmdSpec, cmdStatus, cmdStep } from './commands/tasks.js';

/**
 * Does this invocation write to the store? Decided per operation, not per
 * command name: `plan check` and `project` only read and must work on a newer
 * store, while `hook stop` — the most frequent writer of all — must not.
 */
function writesStore(cmd: string, args: Args): boolean {
  const sub = args.positional[1];
  switch (cmd) {
    case 'new': case 'add': case 'step': case 'spec': case 'status': case 'move':
    case 'init': case 'review':
      return true;
    case 'plan':
      return ['start', 'set', 'qa', 'finalize'].includes(sub ?? '');
    case 'project':
      return sub === 'set' || sub === 'init';
    case 'config':
      return sub === 'set';
    case 'reindex': case 'adopt':
      return bool(args, 'apply');
    case 'dream': case 'compact':
      return bool(args, 'save');
    case 'migrate':
      return !bool(args, 'dry-run');
    case 'hook':
      return sub === 'stop';
    default:
      return false;
  }
}

/** commands that must never touch the store on their own */
const NO_AUTO = new Set(['mcp', 'install', 'init', 'migrate', 'projects', 'doctor', 'uninstall']);

/**
 * Commands that run on any store at all — newer, half-migrated, config that
 * does not parse — because they are how a person finds out what is wrong, or
 * gets dolly out. They skip the version gate, the conflict warning and the
 * update notice (which may start a network check); doctor reports all three
 * itself, and neither writes the store through the gate's lock.
 */
const SELF_GATED = new Set(['doctor', 'uninstall']);

/** writers that prompt a human: they take the lock per write, never for the whole run */
const INTERACTIVE_WRITERS = new Set(['init', 'review']);

/** the message for a store this dolly is too old to write to */
function newerStoreMsg(state: { store: number; code: number }): string {
  return (
    `this store is at schema version ${state.store}, but this dolly understands ${state.code}. ` +
    'It was written by a newer dolly — upgrade dolly before writing to it.'
  );
}

/**
 * Version skew is the real hazard for a shared store: a teammate on an older
 * dolly writing to a store written by a newer one corrupts it silently. So a
 * newer store refuses writes outright, and reads only warn.
 *
 * Lossless migrations are applied here without being asked; risky ones only warn
 * and wait for `dolly migrate`.
 */
function guardStoreVersion(cmd: string, args: Args): void {
  const store = Store.open();
  if (!store.exists) return;
  // detected once: the per-task part comes from the task cache, and the same
  // answer serves the newer-store check, auto-migration and the warning below
  const state = versionState(store);

  if (state.newer) {
    if (writesStore(cmd, args)) fail(newerStoreMsg(state));
    process.stderr.write(color.yellow(`dolly: ${newerStoreMsg(state)} Reading anyway.\n`));
    return;
  }

  if (NO_AUTO.has(cmd)) return;

  const gen = writeGeneration();
  const applied = maybeAutoMigrate(store, state);
  for (const a of applied) {
    if (a.kind === 'held') process.stderr.write(color.yellow(`dolly: ${a.task}: ${a.detail}\n`));
    else process.stderr.write(color.dim(`dolly: auto-migrated — ${a.detail}\n`));
  }
  const orphan = legacyOrphan(store);
  if (orphan) process.stderr.write(color.yellow(`dolly: ${orphan}\n`));
  // nothing was written: what was pending still is
  const risky = (writeGeneration() === gen ? state : versionState(Store.open())).unsafePending;
  if (risky.length) {
    process.stderr.write(
      color.yellow(
        `dolly: ${risky.length} migration(s) need you to run \`dolly migrate\` (they move or rewrite data, so they are not automatic):\n`,
      ),
    );
    for (const r of risky) process.stderr.write(`  ${r.migration.name} — ${r.detail}\n`);
  }
}

/**
 * Tell a human at a terminal that they are behind. Never an agent, never a
 * machine-read stream, never blocking — see core/update.ts for why.
 */
function notifyUpdate(cmd: string): void {
  try {
    const store = Store.open();
    const notice = updateNotice(cmd, VERSION, {
      storeRoot: store.exists ? store.root : undefined,
    });
    if (notice) process.stderr.write(`${color.dim(notice)}\n`);
  } catch {
    /* an update check must never be the reason a command fails */
  }
}

/**
 * The recorded store and the one on disk disagree. dolly uses the repo's and
 * says so: silently preferring either one hides a store somebody is expecting to
 * see. Kept off machine-read streams.
 */
function warnStoreConflict(cmd: string): void {
  if (cmd === 'mcp' || cmd === 'statusline' || cmd === 'init') return;
  try {
    const clash = storeConflict(locateStore());
    if (!clash) return;
    process.stderr.write(
      color.yellow(
        `dolly: this project has a .dolly/ in the repo, but setup recorded a private store at ${clash.recorded.store}.\n` +
          `  using ${clash.using} — \`dolly init\` to pick one, or delete the other.\n`,
      ),
    );
  } catch {
    /* a warning must never be the reason a command fails */
  }
}

/* --------------------------------- dispatch ------------------------------ */

const SETUP_FLAGS = ['store', 'agents', 'user'];
const SETUP_BOOLS = ['global', 'local', 'mcp', 'no-mcp', 'no-hooks', 'dry-run'];
const INSTALL_BOOLS = ['global', 'local', 'mcp', 'no-mcp', 'no-hooks', 'dry-run'];

/** every flag each command reads — anything else is a typo, and says so */
const FLAGS: Record<string, FlagSpec> = {
  init: { bool: [...SETUP_BOOLS, 'yes', 'no-agents'], value: SETUP_FLAGS },
  board: { bool: ['all', 'mine'], value: ['status', 'tag'] },
  context: { bool: ['brief', 'full'], value: ['limit', 'steps'] },
  new: { value: ['short', 'full', 'file', 'status', 'tag', 'criteria'] },
  step: { bool: ['auto-files', 'private'], value: ['summary', 'files', 'detail', 'detail-file', 'status'] },
  spec: { bool: ['replace-criteria'], value: ['title', 'short', 'short-file', 'full', 'file', 'criteria', 'add-criteria', 'reason'] },
  status: { value: ['note'] },
  project: { value: ['text', 'file'] },
  recall: { bool: ['all-projects'], value: ['kind', 'status', 'since', 'task', 'limit'] },
  why: { value: ['files'] },
  pr: { bool: ['create', 'yes', 'draft'], value: ['base'] },
  compact: { bool: ['save'], value: ['keep', 'through', 'file'] },
  review: { value: ['status'] },
  plan: {
    bool: ['force'],
    value: ['brief', 'brief-file', 'text', 'file', 'question', 'answer', 'short', 'full', 'status'],
  },
  reindex: {
    bool: ['list', 'all-turns', 'apply', 'rebuild', 'include-thinking'],
    value: ['session', 'file', 'limit', 'into', 'title', 'status'],
  },
  continue: { bool: ['fork', 'print'], value: ['session'] },
  update: { bool: ['check', 'dry-run', 'force'] },
  migrate: { bool: ['dry-run'] },
  dream: { bool: ['save', 'week'], value: ['since', 'through', 'file'] },
  config: { bool: ['defaults'] },
  whoami: {},
  projects: { bool: ['prune'] },
  install: { bool: [...INSTALL_BOOLS, 'list'], value: ['agents'] },
  uninstall: { bool: ['global', 'local', 'dry-run', 'yes', 'purge-store'], value: ['agents'] },
  doctor: { bool: ['fix', 'dry-run'] },
  mcp: {},
  hook: { bool: ['raw', 'from-stdin'] },
  statusline: {},
  guide: {},
  help: {},
};
/** other names that keep working; help lists one name per command */
const ALIAS_OF: Record<string, string> = {
  list: 'board', ls: 'board', show: 'context', add: 'new', move: 'status',
  adopt: 'reindex', resume: 'continue',
};

/**
 * The command word: the first token that is not one of the switches allowed
 * before it (`dolly --json board`). Found before parsing because which flags
 * are switches depends on the command — `--full` is one for `show` and takes
 * text for `spec`.
 */
function commandOf(argv: string[]): string | undefined {
  for (const a of argv) {
    if (['--json', '--help', '-h', '--version', '-v'].includes(a)) continue;
    return a.startsWith('-') ? undefined : a;
  }
  return undefined;
}

/** names that were commands once: say where the job went, not "unknown command" */
const REMOVED: Record<string, string> = {
  memo: '`dolly dream` — everything since the last dream, summarized, with lessons for the brief',
  digest: '`dolly dream` (by time) or `dolly compact <ref>` (one long task)',
  current: '`dolly context` — it reads the current task when no ref is given',
  setup: '`dolly init` — on an existing store it reopens the setup screen',
  retitle: '`dolly spec <ref> --title "<new title>"`',
  rename: '`dolly spec <ref> --title "<new title>"`',
  related: '`dolly why <file...>` — tasks across those files, ranked, plus commits; `dolly context` lists a task\'s related tasks',
  defaults: '`dolly config --defaults`',
  version: '`dolly --version`',
};

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const word = commandOf(argv);
  if (word && REMOVED[word]) fail(`\`${word}\` was removed — use ${REMOVED[word]}`);
  const spec = word ? FLAGS[ALIAS_OF[word] ?? word] : undefined;
  let args: Args;
  try {
    // an unknown command word parses loosely, so it fails as an unknown
    // command rather than as an unknown flag of `help`
    args = parseArgs(argv, word && !spec ? undefined : (spec ?? FLAGS.help), word ?? 'dolly');
  } catch (err) {
    // a hook's host (or git) must not fail on a flag this dolly does not know
    // yet — a newer plugin calling an older binary — any more than on anything else
    if (err instanceof ArgError && (word === 'hook' || word === 'statusline')) {
      process.stderr.write(`dolly: ${err.message}\n`);
      return;
    }
    if (err instanceof ArgError) fail(err.message);
    throw err;
  }
  const cmd = args.positional[0];
  // one process is one command: what it derives from the store is reused
  // until it writes. Not the MCP server, which lives across many calls.
  if (cmd !== 'mcp') enableRunMemo({ oneShot: true });

  if (cmd === 'hook' || cmd === 'statusline') return runInHost(cmd, args);

  if (bool(args, 'version')) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (!cmd || cmd === 'help' || bool(args, 'help')) {
    process.stdout.write(`${HELP}\n`);
    return;
  }

  if (cmd === '__update-check') {
    // detached child: do the network lookup, write the cache, say nothing
    await runUpdateCheck();
    return;
  }

  // stdin is one stream: a second `-` would silently get nothing
  const fromStdin = Object.entries(args.flags).flatMap(([k, v]) => (v === '-' ? [k] : Array.isArray(v) ? v.filter((x) => x === '-').map(() => k) : []));
  if (fromStdin.length > 1) fail(`only one flag can read stdin (-), got: ${fromStdin.map((k) => `--${k}`).join(', ')}`);

  if (!SELF_GATED.has(cmd)) {
    guardStoreVersion(cmd, args);
    warnStoreConflict(cmd);
    notifyUpdate(cmd);
  }

  // every write holds the store lock for the whole command, taken before the
  // command loads anything — so what it reads is what is on disk. Not the
  // interactive ones: they would hold it while a human thinks, so they lock
  // each write themselves.
  const store = writesStore(cmd, args) && !INTERACTIVE_WRITERS.has(cmd) ? Store.open() : null;
  // `--detail -` and friends read stdin now: a pipe that stays open must not
  // hold every other writer off while it does
  if (store?.exists && Object.values(args.flags).some((v) => v === '-' || (Array.isArray(v) && v.includes('-')))) primeStdin();
  if (store?.exists) return withStoreLockAsync(store.root, cmd, () => dispatch(cmd, args));
  return dispatch(cmd, args);
}

/**
 * Hooks and the statusline run inside someone else's agent, on every session,
 * turn or render — or inside git, on every commit (`hook commit-msg`).
 * Whatever goes wrong must never surface there — no non-zero
 * exit, no stack trace in a prompt line, no hung turn:
 *  - they run under the hook budget (core/run.ts): stdin, child processes and
 *    lock waits are all capped, and nothing reaches for the network;
 *  - `fail()` throws instead of exiting, and everything is caught here,
 *    stray async errors included;
 *  - they come before the version gate: a newer store only silences the
 *    writer, and the statusline never migrates or writes at all.
 */
async function runInHost(cmd: string, args: Args): Promise<void> {
  startBudget();
  failByThrowing();
  const quietExit = () => process.exit(0);
  process.on('uncaughtException', quietExit);
  process.on('unhandledRejection', quietExit);
  try {
    // the harness's payload is read before the lock, never while holding it
    const t0 = Date.now();
    await primeStdinWithin(HOOK_STDIN_MS);
    spend(Date.now() - t0);
    if (cmd === 'statusline') return cmdStatusline();
    // git's commit-msg hook only reads the store: no migration may land in
    // the middle of somebody's commit
    if (args.positional[1] === 'commit-msg') return cmdHook(args);
    const store = Store.open();
    const writes = writesStore(cmd, args);
    if (store.exists) {
      const state = versionState(store);
      if (state.newer && writes) return;
      // never git archaeology inside someone else's turn: a held rendering
      // is recovered by the next ordinary command
      if (!state.newer) maybeAutoMigrate(store, state, { recover: false });
    }
    // another writer holding the store is not worth holding the host's turn
    // for: this turn's work is still there for the next one to log
    if (store.exists && writes) withStoreLockOr(store.root, `hook ${args.positional[1] ?? ''}`.trim(), () => cmdHook(args), () => undefined, lockWait(10_000));
    else cmdHook(args);
  } catch (err) {
    // said where a person running it by hand sees it; the host shows no stderr
    if (err instanceof Failed) process.stderr.write(`dolly: ${err.message}\n`);
  }
}

async function dispatch(cmd: string, args: Args): Promise<void> {
  switch (cmd) {
    case 'init':
      return cmdInit(args);
    case 'board':
    case 'list':
    case 'ls':
      return cmdBoard(args);
    case 'context':
    case 'show':
      return await cmdContext(args);
    case 'new':
    case 'add':
      return cmdNew(args);
    case 'step':
      return await cmdStep(args);
    case 'spec':
      return await cmdSpec(args);
    case 'status':
    case 'move':
      return await cmdStatus(args);
    case 'project':
      return cmdProject(args);
    case 'recall':
      return await cmdRecall(args);
    case 'why':
      return cmdWhy(args);
    case 'pr':
      return await cmdPr(args);
    case 'compact':
      return await cmdCompact(args);
    case 'review':
      return await cmdReview(args);
    case 'plan':
      return await cmdPlan(args);
    case 'reindex':
    case 'adopt':
      return await cmdReindex(args);
    case 'continue':
    case 'resume':
      return await cmdContinue(args);
    case 'update':
      return await cmdUpdate(args);
    case 'migrate':
      return cmdMigrate(args);
    case 'dream':
      return cmdDream(args);
    case 'config':
      return cmdConfig(args);
    case 'projects':
      return cmdProjects(args);
    case 'whoami':
      return cmdWhoami(args);
    case 'install':
      return cmdInstall(args);
    case 'uninstall':
      return await cmdUninstall(args);
    case 'doctor':
      return cmdDoctor(args);
    case 'mcp':
      return runMcpServer();
    case 'guide':
      return cmdGuide(args);
    default:
      fail(`unknown command "${cmd}" — \`dolly help\``);
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`dolly: ${msg}\n`);
  process.exit(1);
});
