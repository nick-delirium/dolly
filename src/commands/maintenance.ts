/**
 * Looking after dolly itself rather than a task: `config`, `whoami`,
 * `projects`, `migrate` and the self-`update`.
 */
import fs from 'node:fs';
import os from 'node:os';
import { bool, type Args } from '../core/args.js';
import { isDir } from '../core/fsx.js';
import { color, renderProjects, type ProjectRow } from '../core/render.js';
import { applyPlan, dirtyClone, installedVersion, planUpdate } from '../core/selfupdate.js';
import { Store, forgetProject, projectEntry, projectKey, readProjectIndex } from '../core/store.js';
import { readManifest } from '../core/manifest.js';
import { DEFAULT_CONFIG } from '../core/types.js';
import { installKind, latestForCheck } from '../core/update.js';
import { legacyOrphan, migrate, versionState } from '../migrate.js';
import { fail, jsonOut, openStore } from './shared.js';

export function cmdMigrate(args: Args): void {
  const store = openStore();
  const before = versionState(store);
  const report = migrate(store, { dryRun: bool(args, 'dry-run') });
  const orphan = legacyOrphan(store);
  if (bool(args, 'json')) return jsonOut({ ...report, version: before, warning: orphan });
  if (orphan) process.stderr.write(color.yellow(`dolly: ${orphan}\n`));
  if (!report.actions.length) {
    process.stdout.write(
      `${color.dim(`store already at schema version ${before.store} — nothing to migrate`)}\n`,
    );
    return;
  }
  process.stdout.write(
    `${color.dim(`schema version ${before.store} → ${before.code}`)}\n`,
  );
  for (const a of report.actions) {
    process.stdout.write(`  ${color.cyan(a.kind.padEnd(6))} ${a.task.padEnd(28)} ${a.detail}\n`);
  }
  const changes = report.actions.filter((a) => !a.header).length;
  process.stdout.write(
    `\n${changes} change(s)${report.dryRun ? ' — rerun without --dry-run to apply' : ' applied'}\n`,
  );
}

export function cmdConfig(args: Args): void {
  if (bool(args, 'defaults')) return jsonOut(DEFAULT_CONFIG);
  const store = openStore();
  const sub = args.positional[1];
  if (!sub || sub === 'get') {
    const key = args.positional[2];
    if (!key) return jsonOut(store.config);
    return jsonOut(dig(store.config as unknown as Record<string, unknown>, key));
  }
  if (sub === 'set') {
    const key = args.positional[2];
    const raw = args.positional.slice(3).join(' ');
    if (!key || raw === '') fail('usage: dolly config set <key> <value>');
    // identity is per-person: it goes to the gitignored local config, never to
    // the shared one where it would stamp every teammate with the same handle
    if (key === 'user' || key === 'updateCheck' || key === 'redact') {
      const value = coerce(raw);
      store.saveLocal({ [key]: value });
      process.stderr.write(
        color.dim(`written to ${store.localConfigPath} (gitignored — per-person, not shared)\n`),
      );
      return jsonOut(value);
    }
    const next = JSON.parse(JSON.stringify(store.config));
    setDeep(next, key, coerce(raw));
    const local = store.saveConfig(next);
    if (local.length) {
      process.stderr.write(
        color.dim(`${local.join(', ')} written to ${store.localConfigPath} (gitignored — each person's own call: capturing more, or installing into your home; the shared config may only narrow)\n`),
      );
    }
    return jsonOut(dig(next, key));
  }
  fail(`unknown config subcommand "${sub}" — use get|set`);
}

function dig(obj: Record<string, unknown>, key: string): unknown {
  return key.split('.').reduce<unknown>((acc, k) => (acc as Record<string, unknown>)?.[k], obj);
}

function setDeep(obj: Record<string, any>, key: string, value: unknown): void {
  const parts = key.split('.');
  let cur = obj;
  for (const p of parts.slice(0, -1)) {
    cur[p] = cur[p] ?? {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}

function coerce(raw: string): unknown {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  if (raw.startsWith('[') || raw.startsWith('{')) {
    try {
      return JSON.parse(raw);
    } catch {
      /* fall through to string */
    }
  }
  if (raw.includes(',')) return raw.split(',').map((s) => s.trim());
  return raw;
}

export function cmdWhoami(args: Args): void {
  const store = Store.open();
  const entry = projectEntry(store.project);
  const data = {
    user: store.user,
    source: store.identity.source,
    store: store.root,
    storeKind: store.kind,
    /** null until the project has been set up; then the recorded decision */
    storeLocal: store.exists ? store.inProject : (entry?.local ?? null),
    recorded: entry,
    project: store.project,
    initialized: store.exists,
  };
  if (bool(args, 'json')) return jsonOut(data);
  process.stdout.write(`@${store.user} ${color.dim(`(${store.identity.source})`)}\n`);
  process.stdout.write(`store ${store.root} ${color.dim(`(${store.kind}${store.exists ? '' : ', not initialized'})`)}\n`);
  if (store.exists) {
    process.stdout.write(
      store.inProject
        ? `${color.dim('in the repo — commit it, teammates share it')}\n`
        : `${color.dim('outside the repo — private to you, nothing to commit')}\n`,
    );
  }
}

export function cmdProjects(args: Args): void {
  const index = readProjectIndex();
  const here = projectKey(Store.open().project);
  const rows: ProjectRow[] = Object.values(index)
    .map((e) => {
      const live = isDir(e.store);
      const tasks = live ? new Store({ root: e.store, kind: 'found', project: e.path }).loadTasks() : [];
      return {
        path: e.path,
        store: e.store,
        local: e.local,
        tasks: live ? tasks.length : null,
        updated: tasks.map((t) => t.meta.updated).sort().pop() ?? null,
        current: e.path === here,
      };
    })
    .sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? '') || a.path.localeCompare(b.path));

  if (bool(args, 'prune')) {
    const gone = rows.filter((r) => r.tasks === null);
    for (const r of gone) forgetProject(r.path);
    process.stdout.write(
      gone.length
        ? `forgot ${gone.length} project(s) whose store is gone:\n${gone.map((r) => `  ${r.path}`).join('\n')}\n`
        : 'nothing to prune — every recorded store is still there\n',
    );
    return;
  }
  if (bool(args, 'json')) return jsonOut({ projects: rows });
  // realpath, or `~` shortening silently fails wherever HOME is a symlink or an
  // unnormalised path — every row then prints in full and the table stops reading
  let home = os.homedir();
  try {
    home = fs.realpathSync(home);
  } catch {
    /* keep the unresolved one */
  }
  process.stdout.write(`${renderProjects(rows, home)}\n`);
}

export async function cmdUpdate(args: Args): Promise<void> {
  const kind = installKind();
  const plan = planUpdate(kind);
  const current = installedVersion();

  if (bool(args, 'check')) {
    // looked up the way this copy was installed — the registry for a package,
    // the remote's tags for a checkout
    const { latest, source } = await latestForCheck(kind);
    if (!latest) {
      process.stdout.write(
        `dolly ${current} — could not reach ${kind === 'clone' ? 'the git remote' : 'the npm registry'} to compare\n`,
      );
      return;
    }
    const behind = latest !== current;
    process.stdout.write(
      `dolly ${current}${behind ? ` — ${latest} is available` : ' — up to date'} ${color.dim(`(${source})`)}\n`,
    );
    return;
  }

  process.stdout.write(`${color.bold('updating dolly')} (${current})\n`);
  process.stdout.write(`  ${color.dim(plan.reason)}\n`);
  for (const step of plan.steps) process.stdout.write(`  ${color.dim('$')} ${step.join(' ')}\n`);
  if (bool(args, 'dry-run')) {
    process.stdout.write(`\n${color.dim('dry run — nothing executed')}\n`);
    return;
  }

  if (kind === 'clone') {
    const dirty = dirtyClone();
    if (dirty && !bool(args, 'force')) {
      fail(
        `${dirty} — a pull would mix your edits with the update. Commit or stash first, or run with --force.`,
      );
    }
  }

  try {
    applyPlan(plan);
  } catch (err) {
    fail(`update failed: ${(err as Error).message}`);
  }
  const after = installedVersion();
  if (after === current) {
    process.stdout.write(`still dolly ${current} — already at the newest commit/tag\n`);
  } else {
    process.stdout.write(`${color.green('✓')} dolly ${current} → ${after}\n`);
  }
  process.stdout.write(
    color.dim('restart any running agent session so it picks up the new binary\n'),
  );
  if (after !== current) staleInstallsHint();
}

/**
 * What the old dolly wrote into agents' files (instruction blocks, skills,
 * commands) is now behind. This process is still the old code, so it does not
 * rewrite them itself; it says where they are and what refreshes them.
 */
function staleInstallsHint(): void {
  const { manifest } = readManifest();
  const projects = [...new Set(manifest.installs.filter((r) => r.scope === 'local' && r.project).map((r) => r.project!))];
  const global = [...new Set(manifest.installs.filter((r) => r.scope === 'global').map((r) => r.agent))];
  const where = [
    ...(global.length ? [`your user config (${global.join(', ')})`] : []),
    ...projects.map((p) => p),
  ];
  process.stdout.write(
    where.length
      ? `instructions the previous version installed may now be stale in: ${where.join('; ')}\n  \`dolly doctor\` there lists them; \`dolly doctor --fix\` refreshes them\n`
      : '`dolly doctor` in a project lists anything an older dolly installed that is now stale; `dolly doctor --fix` refreshes it\n',
  );
}
