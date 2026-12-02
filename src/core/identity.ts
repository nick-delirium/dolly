import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { gitConfig } from './git.js';
import { readJson, writeJson } from './fsx.js';
import { dollyHome } from './home.js';
import { childTimeout, runMemo, underBudget, waiting } from './run.js';
import { interactive } from './tty.js';

/** resolved per call: DOLLY_HOME must isolate this like every other dolly file */
const cacheFile = () => path.join(dollyHome(), '.dolly', 'identity.json');
/** a gh login can change; re-ask after this long */
const CACHE_TTL_MS = 7 * 86_400_000;
/** gh failed (not installed, not logged in, offline): do not ask again for this long */
const FAILED_TTL_MS = 86_400_000;
const GH_TIMEOUT_MS = 4000;

/** a git-derived handle is re-read by an ordinary command after this long */
const GIT_TTL_MS = 3_600_000;

interface IdentityCache {
  user?: string;
  source?: string;
  at?: string;
  /** when gh last failed to answer */
  failed?: string;
  /** git's answer per project dir, when gh has none */
  git?: Record<string, { user: string; at: string }>;
}

function fromGh(): string | null {
  try {
    const out = waiting(() => execFileSync('gh', ['api', 'user', '--jq', '.login'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: childTimeout(GH_TIMEOUT_MS),
      killSignal: 'SIGKILL',
      env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    })).trim();
    return out || null;
  } catch {
    return null;
  }
}

/** git remote URLs carry the owner, not the author — only used as a weak hint */
function fromGit(cwd: string): string | null {
  const email = gitConfig('user.email', cwd);
  if (email) {
    // github noreply addresses carry the handle: 12345+handle@users.noreply...
    const m = /^([^@]+)@users\.noreply\.github\.com$/.exec(email);
    if (m) return m[1].replace(/^\d+\+/, '');
    const local = email.split('@')[0];
    if (local) return local;
  }
  // no email configured: a name is still better than $USER, which is often
  // just the laptop's account and identical across a team's CI
  const name = gitConfig('user.name', cwd);
  return name ? name.trim().replace(/\s+/g, '-').toLowerCase() : null;
}

export interface Identity {
  user: string;
  source: 'env' | 'config' | 'gh' | 'git' | 'os';
}

/**
 * May this process ask GitHub who the user is? `gh api user` is a network
 * call that took a hanging `gh` 4 s per invocation, and an unauthenticated
 * one ~40 ms forever: so only a person at a terminal running dolly
 * themselves, never a hook, the statusline or an agent's command.
 */
function mayAskGh(): boolean {
  return !underBudget() && interactive();
}

/**
 * Resolve the handle stamped on every step. Preference order:
 * DOLLY_USER -> store config.user -> `gh api user` (cached; asked only from a
 * person's own terminal) -> git email -> $USER
 */
export function resolveIdentity(cwd: string, configUser?: string | null): Identity {
  const env = process.env.DOLLY_USER?.trim() || process.env.DOLLIE_USER?.trim();
  if (env) return { user: env, source: 'env' };
  if (configUser) return { user: configUser, source: 'config' };
  return runMemo(`identity\u0000${cwd}\u0000${dollyHome()}`, () => discover(cwd));
}

/**
 * The handle as far as it can be told without asking anyone or writing
 * anything — for `dolly doctor`, which never reaches for the network and
 * leaves every cache as it found it.
 */
export function peekIdentity(cwd: string, configUser?: string | null): Identity {
  const env = process.env.DOLLY_USER?.trim() || process.env.DOLLIE_USER?.trim();
  if (env) return { user: env, source: 'env' };
  if (configUser) return { user: configUser, source: 'config' };
  const c = readJson<IdentityCache | null>(cacheFile(), null);
  if (c?.user) return { user: c.user, source: 'gh' };
  const kept = c?.git?.[cwd];
  if (kept?.user) return { user: kept.user, source: 'git' };
  const git = fromGit(cwd);
  if (git) return { user: git, source: 'git' };
  return { user: process.env.USER || process.env.USERNAME || 'unknown', source: 'os' };
}

/* --------------------------------- aliases -------------------------------- */

/**
 * One person, several handles: `@nick.delirium` (git email) and
 * `@nick-delirium` (gh login) stamped the same person's steps, and the board,
 * `--mine`, "your step 13" and `current` treated them as two. The shared
 * config may say so — `"aliases": { "nick-delirium": ["nick.delirium"] }`,
 * canonical → the other handles — and every reader folds them at read time.
 * Nothing recorded is rewritten: history keeps the handle it was written
 * with. One level only (an alias of an alias is not followed), and the first
 * canonical to claim an alias keeps it, so a hand-edited config can never
 * loop or flip-flop.
 */
export function aliasMap(config: { aliases?: unknown }): Map<string, string> {
  const out = new Map<string, string>();
  const raw = config.aliases;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [canon, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!canon.trim() || !Array.isArray(list)) continue;
    for (const a of list) {
      if (typeof a !== 'string' || !a.trim() || a === canon || out.has(a)) continue;
      out.set(a.trim(), canon.trim());
    }
  }
  return out;
}

/** the handle `user` is folded to: its canonical one, or itself */
export function canonicalUser(config: { aliases?: unknown }, user: string): string {
  return aliasMap(config).get(user) ?? user;
}

/** every handle that is the same person as `user`, `user` itself first */
export function handlesOf(config: { aliases?: unknown }, user: string): string[] {
  const map = aliasMap(config);
  const canon = map.get(user) ?? user;
  const out = [user];
  if (canon !== user) out.push(canon);
  for (const [a, c] of map) if (c === canon && !out.includes(a)) out.push(a);
  return out;
}

/** a shared config's `aliases` that cannot mean what it says — for `dolly doctor` */
export function aliasProblems(config: { aliases?: unknown }): { severity: 'warning'; code: string; file: string; message: string }[] {
  const raw = config.aliases;
  if (raw === undefined) return [];
  const bad = (message: string) => ({ severity: 'warning' as const, code: 'aliases', file: 'config.json', message });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [bad('`aliases` is not an object of handle → [other handles] — ignored')];
  const out: ReturnType<typeof bad>[] = [];
  const claimed = new Map<string, string>();
  const entries = Object.entries(raw as Record<string, unknown>);
  for (const [canon, list] of entries) {
    if (!Array.isArray(list)) {
      out.push(bad(`aliases.${canon} is not a list of handles — ignored`));
      continue;
    }
    if (list.some((a) => typeof a !== 'string' || !a.trim())) out.push(bad(`aliases.${canon} holds entries that are not handles — those are ignored`));
    for (const a of list.filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))) {
      if (a === canon) out.push(bad(`aliases.${canon} lists itself`));
      else if (claimed.has(a)) out.push(bad(`"${a}" is an alias of both @${claimed.get(a)} and @${canon} — @${claimed.get(a)} keeps it`));
      else claimed.set(a, canon);
    }
  }
  for (const [canon] of entries) {
    const above = claimed.get(canon);
    if (above) out.push(bad(`@${canon} has aliases but is itself an alias of @${above} — fold them under @${above}; aliases are one level deep`));
  }
  return out;
}

function save(c: IdentityCache): void {
  try {
    // aside: a cache, not the store — writing it must not make this command re-read
    writeJson(cacheFile(), c, { aside: true });
  } catch {
    /* a cache that cannot be written only costs the next lookup */
  }
}

function discover(cwd: string): Identity {
  const c = readJson<IdentityCache | null>(cacheFile(), null);
  const fresh = c?.user && Date.now() - Date.parse(c.at ?? '') < CACHE_TTL_MS;
  if (fresh) return { user: c!.user!, source: 'gh' };
  const failedRecently = Date.now() - Date.parse(c?.failed ?? '') < FAILED_TTL_MS;
  if (mayAskGh() && !failedRecently) {
    const gh = fromGh();
    // a failure is remembered too: an unauthenticated gh cost every command ~40 ms
    save(gh ? { ...c, user: gh, source: 'gh', at: new Date().toISOString(), failed: undefined } : { ...c, failed: new Date().toISOString() });
    if (gh) return { user: gh, source: 'gh' };
  }
  // gh not asked or unreachable: a stale answer still beats guessing from git
  if (c?.user) return { user: c.user, source: 'gh' };
  // git's answer, kept per project: a hook takes the last one whatever its
  // age (no process spawned on every render), a command re-asks after a while
  const kept = c?.git?.[cwd];
  if (kept?.user && (underBudget() || Date.now() - Date.parse(kept.at) < GIT_TTL_MS)) return { user: kept.user, source: 'git' };
  const git = fromGit(cwd);
  if (git) {
    const cutoff = Date.now() - 30 * 86_400_000;
    const others = Object.entries(c?.git ?? {}).filter(([k, v]) => k !== cwd && Date.parse(v?.at ?? '') > cutoff);
    save({ ...c, git: Object.fromEntries([...others, [cwd, { user: git, at: new Date().toISOString() }]]) });
    return { user: git, source: 'git' };
  }
  return { user: process.env.USER || process.env.USERNAME || 'unknown', source: 'os' };
}
