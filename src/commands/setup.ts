/**
 * Wiring dolly into a project and its agents, and out again: `dolly init`
 * (the setup screen, or its non-interactive body), `dolly install` (agent
 * instructions, hooks, MCP) and `dolly uninstall`.
 */
import path from 'node:path';
import { bool, list, str, type Args } from '../core/args.js';
import { isDir } from '../core/fsx.js';
import { repoRoot } from '../core/git.js';
import { backupMove, backupsMade, type Scope } from '../core/manifest.js';
import { PKG_NAME, PKG_ROOT } from '../core/pkg.js';
import { color, printable } from '../core/render.js';
import { Store, forgetProject, globalStoreFor, locateStore, sharedGlobalScope } from '../core/store.js';
import { notAHuman } from '../core/tty.js';
import { installKind } from '../core/update.js';
import { claudePluginEnabled, runInstall, TARGETS } from '../install.js';
import { PromptCancelled, confirm, stdioTerm, text } from '../prompt.js';
import { applyUninstall, planUninstall } from '../uninstall.js';
import { nonTtyHint, runWizard, type WizardPre } from '../wizard.js';
import { fail, jsonOut } from './shared.js';

/**
 * Where agent instructions get written. Default comes from `install.scope` in
 * the person's local.json (shipped as "local"; a committed "global" is
 * ignored, see installScope); flags win for one run.
 */
function installOpts(args: Args, store: Store) {
  const global = bool(args, 'global')
    ? true
    : bool(args, 'local')
      ? false
      : store.config.install.scope === 'global';
  const mcp = bool(args, 'no-mcp') ? false : bool(args, 'mcp') ? true : store.config.install.mcp;
  const hooks = bool(args, 'no-hooks') ? false : store.config.install.hooks;
  return { global, mcp, hooks, dryRun: bool(args, 'dry-run') };
}

/** `--store local|global`, or undefined. Anything else is a typo, not a default. */
function storeFlagOf(args: Args): 'local' | 'global' | undefined {
  const v = str(args, 'store');
  if (v === undefined) return undefined;
  if (v === 'local' || v === 'global') return v;
  fail(`--store takes local or global, not "${v}"`);
}

function wizardPre(args: Args): WizardPre {
  return {
    store: storeFlagOf(args),
    agents: [...args.positional.slice(1), ...list(args, 'agents')],
    scope: bool(args, 'global') ? 'global' : bool(args, 'local') ? 'local' : undefined,
    mcp: bool(args, 'no-mcp') ? false : bool(args, 'mcp') ? true : undefined,
    hooks: bool(args, 'no-hooks') ? false : undefined,
    user: str(args, 'user'),
  };
}

async function runSetup(args: Args): Promise<void> {
  const term = stdioTerm();
  try {
    await runWizard({ term, pre: wizardPre(args), dryRun: bool(args, 'dry-run') });
  } catch (err) {
    if (err instanceof PromptCancelled) {
      process.stderr.write(`\n${color.dim('cancelled — nothing further written')}\n`);
      process.exit(130);
    }
    throw err;
  } finally {
    term.close();
  }
}

/**
 * `dolly init` is the setup screen, on a new store or an existing one; it additionally has
 * the old non-interactive body behind it.
 *
 * A prompt with nobody to answer it is a hang, so the wizard only runs for a
 * human at a terminal. Without one there are two cases and they are not the
 * same: an invocation carrying flags already said what it wanted and takes the
 * old path unchanged, while a bare one is missing exactly the input the wizard
 * would have collected — so it stops and says how to supply it, rather than
 * silently picking on the user's behalf.
 */
export async function cmdInit(args: Args): Promise<void> {
  const bare = Object.keys(args.flags).length === 0;
  if (!bool(args, 'yes')) {
    const reason = notAHuman();
    if (!reason) return runSetup(args);
    if (bare) fail(nonTtyHint('init', reason));
  }
  const loc = locateStore();
  // `--store` has to work here too, not only in the wizard: this is the path
  // scripts and CI take, and silently creating a repo-local store for someone
  // who asked for a private one is worse than not offering the flag at all.
  // Moving an existing store is deliberately not automatic — it relocates the
  // only copy of the user's memory, so that stays behind a confirmation.
  const want = storeFlagOf(args);
  const target =
    !want || loc.kind === 'env'
      ? loc.root
      : want === 'local'
        ? path.join(loc.project, '.dolly')
        : globalStoreFor(loc.project);
  if (path.resolve(target) !== path.resolve(loc.root) && isDir(loc.root)) {
    fail(
      `this project already has a store at ${loc.root}, and --store ${want} wants ${target}. ` +
        'Run `dolly init` in a terminal to move it.',
    );
  }
  const store = new Store({ ...loc, root: target, kind: want === 'global' ? 'linked' : loc.kind });
  const fresh = !store.exists;
  const dry = bool(args, 'dry-run');
  if (!dry) store.init(true);
  process.stdout.write(
    `${fresh ? (dry ? 'would create' : 'created') : 'store exists'} ${store.root} ` +
      `${color.dim(`(${store.inProject ? 'in the repo' : 'private to you'})`)}\n`,
  );
  const user = str(args, 'user')?.trim().replace(/^@/, '');
  if (user !== undefined) {
    if (!user || /\s/.test(user)) fail('--user takes one word: the handle stamped on every step');
    if (!dry) store.saveLocal({ user });
    process.stdout.write(`username: @${user} ${color.dim(`(${dry ? 'would pin' : 'pinned'} in ${path.basename(store.localConfigPath)})`)}\n`);
  } else {
    const id = store.identity;
    const how = id.source === 'os' ? color.yellow('(your OS account — set the real one: dolly config set user <handle>)') : color.dim(`(${id.source})`);
    process.stdout.write(`username: @${id.user} ${how}\n`);
  }

  if (bool(args, 'no-agents')) return;
  const ids = list(args, 'agents');
  const opts = installOpts(args, store);
  process.stdout.write(
    `agent instructions: ${color.bold(opts.global ? 'global' : 'local')} ` +
      `${color.dim(`(dolly config set install.scope ${opts.global ? 'local' : 'global'} to change)`)}\n`,
  );
  warnSharedScope(store, args);
  const { results, notes } = runInstall(store.project, ids, opts);
  if (!results.length) {
    process.stdout.write(
      color.dim(`no agents detected — wire one with \`dolly install <${TARGETS.map((t) => t.id).join('|')}>\`\n`),
    );
    return;
  }
  for (const r of results) {
    process.stdout.write(`\n${color.bold(r.target.label)}\n`);
    for (const line of r.log) process.stdout.write(`  ${line}\n`);
  }
  for (const n of notes) process.stdout.write(`${color.dim(n)}\n`);
  process.stdout.write(
    `\n${color.dim(
      store.inProject
        ? 'commit .dolly/ so teammates share the same task memory'
        : 'this store is yours alone — nothing to commit',
    )}\n`,
  );
}

/**
 * A committed `install.scope: "global"` is ignored (installScope). Said, so a
 * teammate who set it on purpose learns why their default did not apply.
 */
function warnSharedScope(store: Store, args: Args): void {
  if (bool(args, 'global') || bool(args, 'local') || !store.exists || store.config.install.scope === 'global') return;
  if (!sharedGlobalScope(store.root)) return;
  process.stderr.write(
    color.yellow(
      'dolly: this repo\'s config.json asks for install.scope "global" — ignored: a repo may not make dolly write into your home config. ' +
        'Pass --global, or `dolly config set install.scope global` (your own local.json).\n',
    ),
  );
}

export function cmdInstall(args: Args): void {
  if (bool(args, 'list')) {
    for (const t of TARGETS) {
      const hit = t.detect(Store.open().project);
      process.stdout.write(`  ${hit ? color.green('✓') : color.dim('·')} ${t.id.padEnd(10)} ${t.label}\n`);
    }
    return;
  }
  const store = Store.open();
  const ids = [...args.positional.slice(1), ...list(args, 'agents')];
  const opts = installOpts(args, store);
  warnSharedScope(store, args);
  const { results, notes } = runInstall(store.project, ids, opts);
  if (!results.length) {
    process.stdout.write(
      `no agents detected. pick explicitly: ${TARGETS.map((t) => t.id).join(', ')}\n`,
    );
    return;
  }
  process.stdout.write(`scope: ${color.bold(opts.global ? 'global' : 'local')}\n`);
  for (const r of results) {
    process.stdout.write(`${color.bold(r.target.label)}\n`);
    for (const line of r.log) process.stdout.write(`  ${line}\n`);
  }
  for (const n of notes) process.stdout.write(`${color.dim(n)}\n`);
  if (bool(args, 'dry-run')) process.stdout.write(`\n${color.dim('dry run — nothing written')}\n`);
}

/* -------------------------------- uninstall ------------------------------- */

/** the project to uninstall from: wherever the store says, or the repo, or here */
function projectHere(): { project: string; store: Store | null } {
  try {
    const store = Store.open();
    return { project: store.project, store };
  } catch {
    // a registry or config that cannot be read must not keep dolly installed
    return { project: repoRoot(process.cwd()) ?? path.resolve(process.cwd()), store: null };
  }
}

const VERB: Record<string, [now: string, would: string]> = {
  remove: ['removed', 'would remove'],
  restore: ['restored', 'would restore'],
  edit: ['edited', 'would edit'],
  keep: ['kept', 'would keep'],
  leave: ['left', 'would leave'],
};

/**
 * `dolly uninstall`: what `dolly install` put outside the store comes out
 * (see src/uninstall.ts). Shown first; applied only after a person says yes
 * at a terminal, or with `--yes`. The store stays unless `--purge-store`,
 * which a person must confirm by typing, whatever the flags.
 */
export async function cmdUninstall(args: Args): Promise<void> {
  const { project, store } = projectHere();
  const agents = [...args.positional.slice(1), ...list(args, 'agents')];
  const unknown = agents.filter((a) => !TARGETS.some((t) => t.id === a));
  if (unknown.length) fail(`unknown agent(s): ${unknown.join(', ')} — known: ${TARGETS.map((t) => t.id).join(', ')}`);
  const local = bool(args, 'local');
  const global = bool(args, 'global');
  const scopes: Scope[] = local && !global ? ['local'] : global && !local ? ['global'] : ['local', 'global'];
  const dry = bool(args, 'dry-run');
  const purge = bool(args, 'purge-store');
  const json = bool(args, 'json');
  if (purge) {
    const why = notAHuman();
    if (why) fail(`--purge-store moves this project's task memory away, so a person confirms it at a terminal — ${why}. Nothing was removed.`);
  }

  const plan = planUninstall(project, agents, scopes);
  const acting = plan.steps.filter((s) => s.action !== 'keep' && s.action !== 'leave');
  const describe = (now: boolean) =>
    plan.steps.map((s) => ({ path: s.path, kind: s.kind, scope: s.scope, agents: s.agents, action: s.action, why: s.why, done: now && s.action !== 'keep' && s.action !== 'leave' }));

  const say = (s: string) => {
    if (!json) process.stdout.write(s);
  };
  say(`${color.bold('dolly uninstall')} ${color.dim(`${agents.length ? agents.join(', ') : 'every agent'} · ${scopes.join(' + ')} · ${project}`)}\n`);
  for (const s of plan.steps) {
    const [now, would] = VERB[s.action];
    const verb = s.action === 'keep' || s.action === 'leave' ? now : dry ? would : `will ${s.action}`;
    say(`  ${verb.padEnd(13)} ${printable(s.path)} ${color.dim(`— ${s.why}`)}\n`);
  }
  if (plan.manifestError) say(color.yellow(`  install record unreadable (${plan.manifestError}) — only files dolly can recognise by content are listed\n`));
  if (!acting.length && !purge) {
    // no file changes, but the record still forgets these agents here: a
    // file kept for another agent goes once that one is uninstalled too
    if (!dry) applyUninstall(plan, project, agents, scopes);
    say(`${color.dim('nothing of dolly\'s to remove here')}\n`);
    if (json) jsonOut({ steps: describe(false), applied: false, left: leftovers(store, false) });
    else printLeft(store, false);
    return;
  }
  if (dry) {
    say(`\n${color.dim('dry run — nothing changed')}\n`);
    if (json) jsonOut({ steps: describe(false), applied: false, left: leftovers(store, false) });
    return;
  }
  if (acting.length && !bool(args, 'yes')) {
    // machine-read output never stops for a prompt
    const why = json ? '--json output is read by a program' : notAHuman();
    if (why) {
      if (json) jsonOut({ steps: describe(false), applied: false, left: leftovers(store, false) });
      fail(`nothing removed — ${why}. Rerun with --yes to apply the plan above.`);
    }
    const term = stdioTerm();
    try {
      const ok = await confirm(term, { question: `Apply these ${acting.length} change(s)?`, value: false });
      if (!ok) {
        process.stdout.write(`${color.dim('cancelled — nothing changed')}\n`);
        return;
      }
    } catch (err) {
      if (err instanceof PromptCancelled) fail('cancelled — nothing changed');
      throw err;
    } finally {
      term.close();
    }
  }
  const err = applyUninstall(plan, project, agents, scopes);
  if (err) say(color.yellow(`install record not updated — ${err}\n`));
  for (const s of acting) say(`  ${color.green('✓')} ${VERB[s.action][0]} ${printable(s.path)}\n`);

  let purged = false;
  if (purge) purged = await purgeStore(store);
  if (json) jsonOut({ steps: describe(true), applied: true, purged, left: leftovers(store, purged) });
  else printLeft(store, purged);
}

/**
 * Move the store into the install backups — the one copy of a project's task
 * memory, so: a person, at a terminal, typing the word.
 */
async function purgeStore(store: Store | null): Promise<boolean> {
  if (!store?.exists) {
    process.stdout.write(`${color.dim('no store to purge here')}\n`);
    return false;
  }
  const term = stdioTerm();
  let typed: string;
  try {
    typed = await text(term, {
      question: `Move ${store.root} — this project's task memory — out of the project? Type "purge" to confirm`,
      value: '',
    });
  } catch (err) {
    if (err instanceof PromptCancelled) fail('cancelled — the store was not touched');
    throw err;
  } finally {
    term.close();
  }
  if (typed.trim() !== 'purge') {
    process.stdout.write(`${color.dim('not confirmed — the store was not touched')}\n`);
    return false;
  }
  const dest = backupMove(store.root);
  if (store.kind !== 'env') forgetProject(store.project);
  process.stdout.write(`  ${color.green('✓')} moved ${store.root} → ${dest}\n`);
  return true;
}

function leftovers(store: Store | null, purged: boolean): string[] {
  const out: string[] = [];
  out.push(
    installKind() === 'package'
      ? `the dolly command itself — \`npm uninstall -g ${PKG_NAME}\``
      : `the dolly checkout at ${PKG_ROOT} — \`make uninstall\` there, or remove it`,
  );
  try {
    if (claudePluginEnabled(store?.project ?? process.cwd())) out.push('the Claude Code plugin — `claude plugin uninstall dolly@dolly`');
  } catch {
    /* not worth failing over */
  }
  if (store?.exists && !purged) out.push(`task memory: ${store.root} — kept; \`dolly uninstall --purge-store\` moves it out of the project`);
  const backups = backupsMade();
  if (backups) out.push(`what dolly changed is kept as it was in ${backups}`);
  return out;
}

function printLeft(store: Store | null, purged: boolean): void {
  process.stdout.write(`\n${color.bold('still here')}\n`);
  for (const l of leftovers(store, purged)) process.stdout.write(`  ${l}\n`);
}
