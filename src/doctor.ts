/**
 * `dolly doctor`: everything wrong with dolly here, as data — the store, its
 * renderings, lock, cache and git wiring, what is committed, what install put
 * where, who you are, which dolly runs. Read-only: no migration, no cache
 * write, no network, no `gh` — it must work on a store that every other
 * command refuses (newer, half-merged, config that does not parse).
 *
 * A finding may carry a fix. Fixes are only what is provably safe and
 * reversible: re-render a rendering that merely lags its record, clear the
 * derived cache, clear a dead writer's lock, add a missing .gitignore or
 * .gitattributes line, refresh an instruction block an older dolly wrote, re-run an
 * install that is recorded with its options. None deletes text a person wrote.
 */
import fs from 'node:fs';
import path from 'node:path';
import { JsonFileError, appendLine, exists, readJson, readTextOr } from './core/fsx.js';
import { gitOut, repoRoot } from './core/git.js';
import { aliasProblems, peekIdentity } from './core/identity.js';
import { futureDreams } from './core/dream.js';
import { clearDeadLock, lockState, withStoreLock } from './core/lock.js';
import { readManifest, type InstallRecord } from './core/manifest.js';
import { PKG_ROOT, VERSION } from './core/pkg.js';
import { storeProblems, type StoreProblem } from './core/problems.js';
import { storeTextProblems } from './core/redact.js';
import { recordedFilesGone } from './core/related.js';
import { renderingState, repairRenderings } from './core/renderings.js';
import { stepsRecovery } from './core/recover.js';
import {
  REQUIRED_ATTRIBUTES,
  REQUIRED_IGNORES,
  STORE_DIRNAME,
  Store,
  locateStore,
  missingAttributes,
  missingIgnores,
  sharedGlobalScope,
  sharedUserLeak,
  storeConflict,
  storeVersion,
} from './core/store.js';
import { cacheStatus, clearCache } from './core/taskcache.js';
import { STORE_VERSION } from './core/types.js';
import { installKind, isNewer, readCache } from './core/update.js';
import { Footprint, hookCommands, walk, type Item } from './footprint.js';
import { TARGETS, installHome, runInstall, survey } from './install.js';
import { legacyOrphan, versionState } from './migrate.js';
import { stampedBlock } from './templates/instructions.js';

export type GroupId = 'store' | 'renderings' | 'lock' | 'cache' | 'privacy' | 'git' | 'install' | 'identity' | 'versions';

export const GROUPS: { id: GroupId; title: string }[] = [
  { id: 'store', title: 'store integrity' },
  { id: 'renderings', title: 'renderings' },
  { id: 'lock', title: 'write lock' },
  { id: 'cache', title: 'task cache' },
  { id: 'privacy', title: 'privacy (what is committed)' },
  { id: 'git', title: 'git wiring' },
  { id: 'install', title: 'installed for agents' },
  { id: 'identity', title: 'identity' },
  { id: 'versions', title: 'versions' },
];

export type Severity = 'error' | 'warning' | 'info' | 'ok';

export interface Fix {
  /** what it will do, said before it is done */
  describe: string;
  /** runs under the store lock, and only on a store this dolly may write */
  store: boolean;
  apply(): string[];
}

export interface Finding {
  group: GroupId;
  severity: Severity;
  code: string;
  message: string;
  /** store-relative for store findings, absolute for install ones */
  file?: string;
  line?: number;
  fix?: Fix;
}

export interface DoctorReport {
  project: string;
  store: string | null;
  storeExists: boolean;
  /** this dolly may write the store (not newer, config readable) */
  writable: boolean;
  findings: Finding[];
}

const RENDERING_CODES = new Set(['task-stale', 'task-unimported', 'task-stray', 'steps-stale', 'steps-unimported', 'steps-stray']);

function fromProblem(p: StoreProblem, group: GroupId): Finding {
  return { group, severity: p.severity, code: p.code, message: p.message, file: p.file, line: p.line };
}

/** the `dolly` a shell (and every hook) would run, resolved */
function dollyOnPath(): string | null {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of process.platform === 'win32' ? ['dolly.cmd', 'dolly.exe', 'dolly'] : ['dolly']) {
      const f = path.join(dir, name);
      try {
        fs.accessSync(f, fs.constants.X_OK);
        if (fs.statSync(f).isFile()) return f;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

function versionNear(file: string): string | null {
  let d = path.dirname(file);
  for (let i = 0; i < 6; i++) {
    const pkg = readJson<{ name?: string; version?: string } | null>(path.join(d, 'package.json'), null);
    if (pkg?.name === '@dlrm/dolly' && pkg.version) return pkg.version;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return null;
}

const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

function checkVersions(out: Finding[]): void {
  const add = (severity: Severity, code: string, message: string) => out.push({ group: 'versions', severity, code, message });
  add('ok', 'binary', `dolly ${VERSION} (${installKind()} at ${PKG_ROOT})`);
  const onPath = dollyOnPath();
  const self = real(path.join(PKG_ROOT, 'dist', 'cli.js'));
  if (!onPath) add('warning', 'path', 'no `dolly` on PATH — hooks and agent configs call `dolly`, and would do nothing');
  else if (real(onPath) !== self) {
    const v = versionNear(real(onPath));
    add('warning', 'path', `\`dolly\` on PATH is another copy — ${real(onPath)}${v ? ` (dolly ${v})` : ''}, not ${self} (dolly ${VERSION}); hooks and agents run that one`);
  } else add('ok', 'path', `\`dolly\` on PATH is this one (${onPath})`);
  // what the last background check learned; doctor itself never asks
  const cache = readCache();
  if (cache?.latest && isNewer(cache.latest, VERSION)) {
    add('info', 'update', `dolly ${cache.latest} is available (as of ${cache.checkedAt.slice(0, 10)}) — \`dolly update\``);
  }
}

function checkIdentity(out: Finding[], store: Store): void {
  const id = peekIdentity(store.project, store.config.user);
  const add = (severity: Severity, code: string, message: string) => out.push({ group: 'identity', severity, code, message });
  if (id.source === 'os') add('warning', 'handle', `@${id.user} — from your OS account, so steps may carry a name nobody knows you by; \`dolly config set user <handle>\``);
  else add('ok', 'handle', `@${id.user} (${{ env: 'DOLLY_USER', config: 'pinned in local.json', gh: 'gh login, cached', git: 'git config' }[id.source]})`);
}

function checkLock(out: Finding[], root: string): void {
  const st = lockState(root);
  const fix: Fix = { describe: 'clear the dead writer’s lock (taken and released the way any writer would)', store: false, apply: () => clearDeadLock(root) };
  if (st.strayMarker) out.push({ group: 'lock', severity: 'warning', code: 'steal-marker', message: 'a stale write.lock.steal from a writer that died', file: '.local/write.lock.steal', fix });
  if (!st.present) {
    out.push({ group: 'lock', severity: 'ok', code: 'free', message: 'not held' });
    return;
  }
  const who = st.holder ? `pid ${st.holder.pid}${st.holder.label ? ` (${st.holder.label})` : ''}${st.holder.here ? '' : ` on ${st.holder.host}`}` : 'an unwritten lock';
  if (st.dead) {
    out.push({ group: 'lock', severity: 'warning', code: 'dead-lock', message: `held by ${who}, which is gone (${Math.round(st.ageMs / 1000)}s old) — the next writer takes it over`, file: '.local/write.lock', fix: st.strayMarker ? undefined : fix });
  } else {
    out.push({ group: 'lock', severity: 'info', code: 'held', message: `held by ${who} for ${Math.round(st.ageMs / 1000)}s`, file: '.local/write.lock' });
  }
}

function checkCache(out: Finding[], root: string): void {
  const c = cacheStatus(root);
  const fix: Fix = { describe: 'clear the task cache (derived; the next command rebuilds it)', store: true, apply: () => (clearCache(root) ? ['cleared the task cache'] : []) };
  if (!c) out.push({ group: 'cache', severity: 'ok', code: 'none', message: 'no cache yet' });
  else if (c.current) out.push({ group: 'cache', severity: 'ok', code: 'current', message: `${c.entries} task(s), ${Math.round(c.bytes / 1024)} KB` });
  else if (!c.entries) out.push({ group: 'cache', severity: 'warning', code: 'unreadable', message: `${path.basename(c.file)} does not parse — ignored; clearing it is safe`, fix });
  else out.push({ group: 'cache', severity: 'info', code: 'other-build', message: `built by another dolly build (${c.entries} task(s)) — rebuilt on the next command`, fix });
}

/** files of the store git tracks or would add: what a commit publishes */
function committed(store: Store, repo: string): string[] | null {
  const rel = path.relative(repo, store.root);
  const out = gitOut(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', rel], repo);
  if (out === null) return null;
  return [...new Set(out.split('\0').filter(Boolean))];
}

function checkPrivacy(out: Finding[], store: Store, repo: string | null): void {
  const add = (f: Omit<Finding, 'group'>) => out.push({ group: 'privacy', ...f });
  if (!repo || !store.inProject) {
    add({ severity: 'ok', code: 'private', message: 'a private store — nothing of it is committed' });
    return;
  }
  const files = committed(store, repo);
  if (!files) {
    add({ severity: 'info', code: 'no-git', message: 'git could not list the store’s files — privacy not checked' });
    return;
  }
  let secrets = 0;
  for (const f of files) {
    const abs = path.join(repo, f);
    const rel = path.relative(store.root, abs);
    if (rel === 'local.json' || rel.startsWith(`.local${path.sep}`)) {
      add({ severity: 'error', code: 'local-committed', message: `${rel} is committed or about to be — it is per-person (handle, private notes, cache); \`git rm --cached\` it and keep .gitignore's entry`, file: rel });
      continue;
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 4 * 1024 * 1024) continue;
    const probs = storeTextProblems(rel, readTextOr(abs));
    const homes = probs.filter((p) => p.code === 'home-path');
    for (const p of probs) {
      if (p.code !== 'secret') continue;
      secrets++;
      add({ severity: 'error', code: p.code, message: p.message, file: p.file, line: p.line });
    }
    if (homes.length) {
      add({ severity: 'warning', code: 'home-path', message: `${homes.length} absolute path(s) under a home directory (they name its user) — first on line ${homes[0].line}`, file: rel, line: homes[0].line });
    }
  }
  if (!secrets) add({ severity: 'ok', code: 'scan', message: `${files.length} committed file(s) scanned — no secrets` });
}

/** add lines at the end, never rewriting what is there */
function appendMissing(file: string, lines: string[], head?: string): string[] {
  if (!lines.length) return [];
  if (head && !readTextOr(file)) appendLine(file, head);
  for (const l of lines) appendLine(file, l);
  return [`added to ${path.basename(file)}: ${lines.join(', ')}`];
}

function checkGit(out: Finding[], store: Store, repo: string | null): void {
  const add = (f: Omit<Finding, 'group'>) => out.push({ group: 'git', ...f });
  const ign = missingIgnores(store.root);
  if (ign.length) {
    add({
      severity: 'warning',
      code: 'gitignore',
      message: `.gitignore lacks ${ign.join(', ')} — ${ign.includes('.local/') || ign.includes('local.json') ? 'private notes, the cache and your handle could be committed' : 'temporary files could be committed'}`,
      file: '.gitignore',
      fix: { describe: `add ${ign.join(', ')} to ${STORE_DIRNAME}/.gitignore`, store: true, apply: () => appendMissing(path.join(store.root, '.gitignore'), missingIgnores(store.root)) },
    });
  }
  const attrs = missingAttributes(store.root);
  if (attrs.length) {
    add({
      severity: 'warning',
      code: 'gitattributes',
      message: `.gitattributes lacks ${attrs.length} merge=union line(s) — a merge of two branches' steps will stop on conflicts`,
      file: '.gitattributes',
      fix: {
        describe: `add ${attrs.length} merge=union line(s) to ${STORE_DIRNAME}/.gitattributes`,
        store: true,
        apply: () => appendMissing(path.join(store.root, '.gitattributes'), missingAttributes(store.root), '# dolly: append-only files merge as a union, so git never stops on them'),
      },
    });
  }
  if (!ign.length && !attrs.length) add({ severity: 'ok', code: 'files', message: `.gitignore and .gitattributes hold all ${REQUIRED_IGNORES.length + REQUIRED_ATTRIBUTES.length} lines` });
  if (!repo || !store.inProject) return;
  // the store's file says union; whether git agrees is another question — a
  // repo-level .gitattributes or info/attributes can override it
  const rel = path.relative(repo, store.root);
  // only the lines the store's file has: a missing one is said above
  const probes = REQUIRED_ATTRIBUTES.filter((l) => !attrs.includes(l)).map((l) => path.join(rel, l.split(/\s+/)[0].replace(/\*/g, 'x')));
  if (!probes.length) return;
  const res = gitOut(['check-attr', 'merge', '--', ...probes], repo);
  if (res === null) return;
  const off = res
    .split('\n')
    .filter(Boolean)
    .map((l) => /^(.*): merge: (.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && m[2] !== 'union');
  if (off.length) {
    add({ severity: 'warning', code: 'merge-attr', message: `git does not merge ${off.map((m) => `${m[1]} (merge: ${m[2]})`).join(', ')} as a union — another .gitattributes overrides the store’s` });
  } else if (!attrs.length) add({ severity: 'ok', code: 'merge-attr', message: 'git merges the logs as a union' });
}

/* -------------------------------- install -------------------------------- */

function installFix(record: InstallRecord, project: string): Fix {
  const flags = [record.scope === 'global' ? '--global' : '--local', record.mcp ? '--mcp' : '--no-mcp', ...(record.hooks ? [] : ['--no-hooks'])];
  return {
    describe: `re-run \`dolly install ${record.agent} ${flags.join(' ')}\` (as it was installed)`,
    store: false,
    apply: () => runInstall(record.project ?? project, [record.agent], { global: record.scope === 'global', mcp: record.mcp, hooks: record.hooks, dryRun: false }).results.flatMap((r) => r.log.filter((l) => !l.startsWith('up-to-date'))),
  };
}

function checkInstall(out: Finding[], project: string): void {
  const add = (f: Omit<Finding, 'group'>) => out.push({ group: 'install', ...f });
  const { manifest, error } = readManifest();
  if (error) add({ severity: 'warning', code: 'manifest', message: `install record unreadable — ${error}; install cannot prove which files are its own until it is fixed or removed` });
  const records = manifest.installs.filter((r) => r.scope === 'global' || r.project === project);
  const recordFor = (agent: string, scope: string) => records.find((r) => r.agent === agent && r.scope === scope);
  const items = [...survey(project, [], false), ...survey(project, [], true)];
  // one finding per path: AGENTS.md is written by five targets
  const seen = new Map<string, Item[]>();
  for (const i of items) seen.set(i.path, [...(seen.get(i.path) ?? []), i]);
  const present = new Set<string>();
  for (const [file, its] of seen) {
    const i = its[0];
    const agents = [...new Set(its.map((x) => x.agent))];
    if (i.state !== 'missing' && i.state !== 'refused' && i.state !== 'extra') for (const x of its) present.add(`${x.agent}\0${x.scope}`);
    const rec = agents.map((a) => recordFor(a, i.scope)).find(Boolean);
    const reinstall = rec ? installFix(rec, project) : undefined;
    const hint = `\`dolly install ${agents[0]}${i.scope === 'global' ? ' --global' : ''}\``;
    if (i.kind === 'block') {
      if (i.state === 'stale') {
        add({
          severity: 'warning',
          code: 'block-stale',
          message: `instruction block from dolly ${i.from ?? '≤1.0'}${i.why ? ` — ${i.why}` : ''}`,
          file,
          fix: {
            describe: `refresh the dolly block in ${file}`,
            store: false,
            apply: () => {
              const fp = new Footprint(project, installHome(), false);
              fp.begin(agents[0]);
              const line = fp.block(file, stampedBlock(VERSION));
              const err = fp.commit();
              return [line, ...(err ? [`install record not updated — ${err}`] : [])];
            },
          },
        });
      } else if (i.state === 'edited') add({ severity: 'warning', code: 'block-edited', message: `the dolly block was edited by hand${i.why ? ` and ${i.why}` : ''} — ${hint} replaces it (the edit is kept in the install backups)`, file });
      else if (i.state === 'newer') add({ severity: 'info', code: 'block-newer', message: `written by dolly ${i.from}, newer than this one — upgrade dolly`, file });
      else if (i.state === 'refused') add({ severity: 'warning', code: 'block-broken', message: i.why ?? 'unreadable block', file });
    } else if (i.kind === 'file') {
      if (i.state === 'extra') {
        if (i.owned) add({ severity: 'warning', code: 'no-longer-shipped', message: `dolly no longer ships this, but it is still installed — ${hint} removes it`, file, fix: reinstall });
        else add({ severity: 'info', code: 'foreign', message: 'in a dolly directory, but not dolly’s (or edited since) — left alone', file });
      } else if (i.state === 'stale') add({ severity: 'warning', code: 'file-stale', message: `an older dolly’s copy — ${hint} refreshes it`, file, fix: reinstall });
      else if (i.state === 'edited') add({ severity: 'warning', code: 'file-edited', message: `differs from what dolly writes, and not by dolly — ${hint} replaces it (after a backup)`, file });
    } else if (i.state === 'refused') {
      add({ severity: 'warning', code: `${i.kind}-unreadable`, message: i.why ?? 'cannot be read', file });
    } else if (i.state === 'stale') {
      add({ severity: 'info', code: `${i.kind}-differs`, message: `dolly’s entry here differs from what this dolly writes — ${hint} updates it`, file });
    }
  }
  for (const r of records) {
    add({ severity: 'ok', code: 'installed', message: `${r.agent} (${r.scope}${r.mcp ? ', mcp' : ''}${r.hooks ? ', hooks' : ', no hooks'}) — by dolly ${r.version}, ${r.at.slice(0, 10)}` });
  }
  for (const key of present) {
    const [agent, scope] = key.split('\0');
    if (recordFor(agent, scope)) continue;
    // a shared file alone (AGENTS.md) says nothing about which agent installed it
    const own = items.some((x) => x.agent === agent && x.scope === scope && x.state !== 'missing' && x.state !== 'extra' && (seen.get(x.path)?.length ?? 0) === 1);
    if (own) add({ severity: 'info', code: 'unrecorded', message: `${agent} (${scope}) installed with no install record (dolly ≤1.0) — \`dolly install ${agent}${scope === 'global' ? ' --global' : ''}\` records it` });
  }
  // Claude Code merges hooks from every settings file: two registrations log every turn twice
  const settings = [path.join(installHome(), '.claude', 'settings.json'), path.join(project, '.claude', 'settings.json'), path.join(project, '.claude', 'settings.local.json')];
  for (const event of ['SessionStart', 'Stop']) {
    const sub = event === 'Stop' ? 'stop' : 'session-start';
    const hits = settings.flatMap((f) => {
      const cfg = readJson<unknown>(f, null);
      return hookCommands(cfg, event)
        .filter((c) => c.includes(`dolly hook ${sub}`))
        .map(() => f);
    });
    if (hits.length > 1) {
      add({
        severity: 'warning',
        code: 'hooks-twice',
        message: `the ${event} hook is registered ${hits.length} times (${[...new Set(hits)].join(', ')}) — Claude Code runs every one; keep one install (\`dolly uninstall claude --global\` or \`--local\`)`,
        file: hits[0],
      });
    }
  }
  if (!out.some((f) => f.group === 'install')) add({ severity: 'info', code: 'none', message: `nothing installed here — \`dolly install\` (agents: ${TARGETS.map((t) => t.id).join(', ')})` });
}

/* --------------------------------- store --------------------------------- */

function checkStore(out: Finding[], store: Store): boolean {
  const add = (f: Omit<Finding, 'group'>) => out.push({ group: 'store', ...f });
  add({ severity: 'ok', code: 'where', message: `${store.root} (${store.kind}${store.inProject ? ', in the repo' : ', private'})` });
  let at: number;
  try {
    at = storeVersion(store.root);
  } catch (err) {
    if (!(err instanceof JsonFileError)) throw err;
    add({ severity: 'error', code: 'bad-config', message: `${err.message} — every write is refused until it parses`, file: 'config.json' });
    return false;
  }
  if (at > STORE_VERSION) {
    add({ severity: 'error', code: 'newer-store', message: `schema v${at}, written by a newer dolly (this one understands v${STORE_VERSION}) — writes are refused; upgrade dolly`, file: 'config.json' });
    return false;
  }
  try {
    const st = versionState(store);
    const safe = st.pending.filter((p) => p.migration.safe);
    if (safe.length) add({ severity: 'info', code: 'auto-migrations', message: `${safe.length} lossless migration(s) apply on the next command: ${safe.map((p) => p.detail).join('; ')}` });
    for (const p of st.unsafePending) add({ severity: 'warning', code: 'migration', message: `${p.migration.name} — ${p.detail} — run \`dolly migrate\`` });
    if (!st.pending.length) add({ severity: 'ok', code: 'version', message: `schema v${at}, current` });
  } catch (err) {
    add({ severity: 'error', code: 'migrations', message: `pending migrations could not be checked: ${(err as Error).message}` });
  }
  const orphan = legacyOrphan(store);
  if (orphan) add({ severity: 'warning', code: 'legacy-orphan', message: orphan });
  try {
    const clash = storeConflict(locateStore(store.project));
    if (clash) add({ severity: 'warning', code: 'store-conflict', message: `this repo has a .dolly/, but you chose a private store (${clash.recorded.store}) — auto-log is paused; \`dolly init\` to pick one` });
  } catch {
    /* a registry that cannot be read is said elsewhere */
  }
  const leak = sharedUserLeak(store.root);
  if (leak) add({ severity: 'warning', code: 'shared-user', message: `config.json names user "${leak}" — ignored (it would stamp every teammate); \`dolly migrate\` moves it out`, file: 'config.json' });
  if (sharedGlobalScope(store.root)) {
    add({ severity: 'warning', code: 'shared-scope', message: 'config.json asks for install.scope "global" — ignored: a repo may not steer installs into your home. `dolly config set install.scope global` (your local.json) to choose it', file: 'config.json' });
  }
  // identity aliases that cannot mean what they say, and a dream stamped in the future
  for (const p of aliasProblems(store.config)) add(p);
  try {
    for (const p of futureDreams(store)) add(p);
  } catch {
    /* an unreadable dreams dir is the store scan's to report */
  }
  return true;
}

function checkTasks(out: Finding[], store: Store): void {
  let problems: StoreProblem[];
  try {
    problems = storeProblems(store);
  } catch (err) {
    out.push({ group: 'store', severity: 'error', code: 'scan', message: `the store could not be scanned: ${(err as Error).message}` });
    return;
  }
  let renderingIssues = 0;
  for (const p of problems) {
    if (p.code === 'old-lock') continue; // the lock group says it, with whether the holder lives
    const group: GroupId = RENDERING_CODES.has(p.code) ? 'renderings' : 'store';
    if (group === 'renderings') renderingIssues++;
    out.push(fromProblem(p, group));
  }
  // one fix per task whose renderings only lag (nothing in them the record lacks)
  for (const d of store.taskDirs()) {
    const st = renderingState(d.dir);
    if (!st.actionable || st.held) continue;
    const name = path.basename(d.dir);
    const f = out.find((x) => x.group === 'renderings' && x.file?.startsWith(`${d.rel}`) && !x.fix);
    const fix: Fix = {
      describe: `re-render ${name} from its record (and import whole entries a merge left only in a rendering)`,
      store: true,
      apply: () => {
        const r = repairRenderings(d.dir, peekIdentity(store.project, store.config.user).user);
        return [...r.done, ...r.held.map((h) => `left: ${h}`)];
      },
    };
    if (f) f.fix = fix;
  }
  // a held steps rendering whose woven text the merge's parents in git account
  // for (core/recover.ts): the same import an ordinary command makes
  for (const d of store.taskDirs()) {
    let found = false;
    try {
      found = renderingState(d.dir).held && stepsRecovery(d.dir) !== null;
    } catch {
      /* the store scan above reports what cannot be read */
    }
    if (!found) continue;
    const f = out.find((x) => x.group === 'renderings' && x.code === 'steps-stray' && x.file?.startsWith(`${d.rel}`) && !x.fix);
    if (f) {
      f.fix = {
        describe: `recover the step bodies a merge wove into ${path.basename(d.dir)}'s steps rendering from the merge's parents in git, then re-render it`,
        store: true,
        apply: () => {
          const r = repairRenderings(d.dir, peekIdentity(store.project, store.config.user).user, false, { recover: true });
          return [...r.done, ...r.held.map((h) => `left: ${h}`)];
        },
      };
    }
  }
  // a merge that stopped on a conflict leaves markers wherever union did not
  // apply — config.json, the brief, a rendering a person resolved by hand
  const reported = new Set(problems.filter((p) => p.code === 'conflict-markers').map((p) => p.file));
  walk(store.root, (rel, abs) => {
    if (rel.startsWith(`.local${path.sep}`) || reported.has(rel)) return;
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      return;
    }
    if (st.size > 4 * 1024 * 1024) return;
    const text = readTextOr(abs);
    // both ends of a conflict: a lone ======= is a markdown underline
    const m = /^<{7}(?: .*)?\r?$/m.exec(text);
    if (m && /^>{7}(?: .*)?\r?$/m.test(text)) {
      out.push({ group: 'store', severity: 'error', code: 'conflict-markers', file: rel, line: text.slice(0, m.index).split('\n').length, message: 'an unresolved merge conflict' });
    }
  });
  const tasks = store.taskDirs().length;
  if (!out.some((f) => f.group === 'store' && f.severity !== 'ok' && f.severity !== 'info') && !problems.some((p) => p.code !== 'old-lock' && !RENDERING_CODES.has(p.code))) {
    out.push({ group: 'store', severity: 'ok', code: 'tasks', message: `${tasks} task(s) read cleanly` });
  }
  if (!renderingIssues) out.push({ group: 'renderings', severity: 'ok', code: 'current', message: 'every rendering matches its record' });
  try {
    for (const p of recordedFilesGone(store)) out.push({ group: 'store', ...p });
  } catch {
    /* a task that cannot be read is reported above */
  }
}

/** run every check; nothing is written */
export function diagnose(cwd = process.cwd()): DoctorReport {
  const out: Finding[] = [];
  let store: Store;
  try {
    store = Store.open(cwd);
  } catch (err) {
    out.push({ group: 'store', severity: 'error', code: 'locate', message: `the store could not be located: ${(err as Error).message}` });
    checkInstall(out, repoRoot(cwd) ?? path.resolve(cwd));
    checkVersions(out);
    return { project: path.resolve(cwd), store: null, storeExists: false, writable: false, findings: out };
  }
  let writable = false;
  if (!store.exists) {
    out.push({ group: 'store', severity: 'info', code: 'no-store', message: `no store here (it would be ${store.root}) — \`dolly init\`` });
  } else {
    writable = checkStore(out, store);
    if (writable) checkTasks(out, store);
    else out.push({ group: 'store', severity: 'info', code: 'skipped', message: 'task checks skipped — this dolly cannot read this store safely' });
    checkLock(out, store.root);
    checkCache(out, store.root);
    const repo = repoRoot(store.project);
    checkPrivacy(out, store, repo);
    checkGit(out, store, repo);
  }
  checkInstall(out, store.project);
  checkIdentity(out, store);
  checkVersions(out);
  return { project: store.project, store: store.root, storeExists: store.exists, writable, findings: out };
}

/**
 * Apply every fix the report offers. Store fixes run together under the
 * store lock, and only on a store this dolly may write. Returns what was
 * done, one line each.
 */
export function applyFixes(report: DoctorReport): string[] {
  const fixes = report.findings.filter((f) => f.fix).map((f) => f.fix!);
  const unique = fixes.filter((f, i) => fixes.findIndex((g) => g.describe === f.describe) === i);
  const done: string[] = [];
  const run = (f: Fix) => {
    try {
      done.push(...f.apply());
    } catch (err) {
      done.push(`failed: ${f.describe} — ${(err as Error).message}`);
    }
  };
  for (const f of unique.filter((x) => !x.store)) run(f);
  const store = unique.filter((x) => x.store);
  if (store.length && report.store && report.writable && exists(report.store)) {
    withStoreLock(report.store, 'doctor --fix', () => store.forEach(run));
  }
  return done;
}
