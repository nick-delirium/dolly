import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isDir } from './fsx.js';
import { childTimeout, runMemo, waiting } from './run.js';

/**
 * A git call may never hang dolly: a credential prompt, a lock held by an
 * editor's git, a network filesystem. Every call has a timeout (a fraction of
 * the hook budget inside a hook), never prompts, and never takes git's own
 * optional locks — a hook running beside the agent's `git commit` must not
 * make it fail on index.lock.
 */
const GIT_TIMEOUT_MS = 15_000;
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

/** raw stdout, or null when git failed, timed out, or there was no budget left to run it */
function exec(args: string[], cwd: string): string | null {
  const timeout = childTimeout(GIT_TIMEOUT_MS);
  if (timeout <= 0) return null;
  try {
    return waiting(() => execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout,
      killSignal: 'SIGKILL',
      env: { ...process.env, ...GIT_ENV },
      maxBuffer: 64 * 1024 * 1024,
    }));
  } catch {
    return null;
  }
}

function run(args: string[], cwd: string): string | null {
  return exec(args, cwd)?.trim() ?? null;
}

/** any read-only git call, with the same timeouts and no prompts; raw stdout or null */
export function gitOut(args: string[], cwd: string): string | null {
  return exec(args, cwd);
}

export function repoRoot(cwd: string): string | null {
  return runMemo(`toplevel\u0000${path.resolve(cwd)}`, () => run(['rev-parse', '--show-toplevel'], cwd));
}

/**
 * Make `dir` a git repo if it is not one already, so the out-of-repo stores it
 * holds can be backed up and synced with a single push. Idempotent: an existing
 * repo (and its history) is left untouched. Best-effort — a missing git binary
 * must not break recording a store.
 */
export function ensureRepo(dir: string): void {
  if (isDir(path.join(dir, '.git'))) return;
  const timeout = childTimeout(GIT_TIMEOUT_MS);
  if (timeout <= 0) return;
  try {
    execFileSync('git', ['init', '-q', dir], { stdio: 'ignore', timeout, killSignal: 'SIGKILL', env: { ...process.env, ...GIT_ENV } });
  } catch {
    /* no git, or init failed — storage still works, just not one-push syncable */
  }
}

/**
 * Absolute, symlink-resolved path of the shared git dir, identical across every
 * worktree of a repo (unlike show-toplevel, which is per worktree). git returns
 * it relative by default; --path-format=absolute (git 2.31+, 2021) makes it
 * absolute and fully resolves symlinks, so it matches the realpath'd keys
 * repoIdentity/projectKey compute. null outside a repo.
 */
export function commonDir(cwd: string): string | null {
  return runMemo(`commondir\u0000${path.resolve(cwd)}`, () => findCommonDir(cwd));
}

function findCommonDir(cwd: string): string | null {
  const abs = run(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
  // git before 2.31 does not know --path-format and ECHOES it back with exit 0,
  // so the output starts with the flag itself. Taken at face value every repo
  // shared one global store key, with a newline in its folder name.
  if (abs && !abs.startsWith('-') && path.isAbsolute(abs)) return abs;
  const rel = run(['rev-parse', '--git-common-dir'], cwd);
  if (!rel || rel.startsWith('-')) return null;
  const resolved = path.resolve(cwd, rel.split('\n').pop()!.trim());
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function gitConfig(key: string, cwd: string): string | null {
  const v = run(['config', '--get', key], cwd);
  return v || null;
}

/**
 * Files touched in the working tree plus staged changes, repo-relative. `-z`
 * keeps non-ASCII names literal (without it git prints them quoted and
 * octal-escaped), and `--full-name` makes untracked files repo-relative like
 * the diff output instead of relative to wherever the command ran.
 */
export function changedFiles(cwd: string): string[] {
  const out = new Set<string>();
  for (const args of [
    ['diff', '--name-only', '-z', 'HEAD'],
    ['diff', '--name-only', '-z', '--cached'],
    ['ls-files', '--others', '--exclude-standard', '--full-name', '-z'],
  ]) {
    const res = runRaw(args, cwd);
    if (!res) continue;
    for (const name of res.split('\0')) if (name) out.add(name);
  }
  return [...out].sort();
}

/** like run(), but untrimmed — NUL-separated output must stay intact */
function runRaw(args: string[], cwd: string): string | null {
  return exec(args, cwd);
}

/**
 * The working tree as git sees it, compact enough to keep per conversation:
 * HEAD, and every changed or untracked path (relative to `top`, the repo's
 * root) with its status and size + mtime — so a file edited again while
 * already dirty still reads as changed. `more` when the listing was cut at
 * TREE_MAX paths.
 */
export interface TreeState {
  top: string;
  head: string | null;
  files: Record<string, string>;
  more?: boolean;
}

const TREE_MAX = 2000;

/** the ones of `dirs` (absolute) that lie inside `top`, relative to it */
function inside(top: string, dirs: string[]): string[] {
  // git reports the top with symlinks resolved (/private/var on macOS)
  const real = (d: string) => {
    try {
      return fs.realpathSync(d);
    } catch {
      return path.resolve(d);
    }
  };
  return dirs.map((d) => path.relative(real(top), real(d)).split(path.sep).join('/')).filter((r) => r && !r.startsWith('..'));
}

/** a path relative to `top` that lies inside one of `dirs` (absolute) */
function under(top: string, dirs: string[]): (rel: string) => boolean {
  const prefixes = inside(top, dirs);
  return (rel) => prefixes.some((p) => rel === p || rel.startsWith(`${p}/`));
}

/** the text after the nth space of `s`, or null */
function afterSpaces(s: string, n: number): string | null {
  let at = -1;
  for (let k = 0; k < n; k++) {
    at = s.indexOf(' ', at + 1);
    if (at === -1) return null;
  }
  return s.slice(at + 1);
}

/** fixed fields before the path in `git status --porcelain=v2` entries: changed, renamed/copied, unmerged */
const V2_FIELDS: Record<string, number> = { '1': 8, '2': 9, u: 10 };

/**
 * Null outside a repo, or when git did not answer in time; nothing under
 * `skipDirs` is listed — and git does not walk them either. One `status
 * --untracked-files=all` used to, then the paths were dropped here: it listed
 * and stat'ed every file of an untracked store, and walked every directory of
 * a committed one looking for untracked files (an exclude pathspec does not
 * stop that walk) — at 5k tasks more than half of every session start and
 * every turn's auto-log. So two calls, neither of which enters them:
 *  - tracked changes: `status`, the dirs excluded by pathspec — v2, whose
 *    `# branch.oid` header is HEAD, so no separate rev-parse;
 *  - untracked files: `ls-files --others`, the dirs given as ignore patterns,
 *    which git does not descend into.
 * The entries are the v1 `XY path` pairs a kept tree has always held. One
 * thing `-uall` saw that this does not: a submodule whose only change is
 * untracked files inside it.
 */
export function treeState(cwd: string, skipDirs: string[] = []): TreeState | null {
  const top = repoRoot(cwd);
  if (!top) return null;
  const skipped = inside(top, skipDirs);
  const pathspec = skipped.length ? ['--', '.', ...skipped.map((p) => `:(exclude,literal)${p}`)] : [];
  const tracked = runRaw(['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=no', ...pathspec], top);
  if (tracked === null) return null;
  // a gitignore pattern for exactly that directory, from the top
  const ignore = skipped.flatMap((p) => ['-x', `/${p.replace(/[\\*?[]/g, '\\$&')}/`]);
  const untracked = runRaw(['ls-files', '--others', '--exclude-standard', '-z', ...ignore], top);
  if (untracked === null) return null;
  const skip = under(top, skipDirs);
  let head: string | null = null;
  const entries: [string, string][] = [];
  const parts = tracked.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.startsWith('# branch.oid ')) {
      const oid = e.slice('# branch.oid '.length).trim();
      // `(initial)` before the first commit
      head = /^[0-9a-f]+$/.test(oid) ? oid : null;
      continue;
    }
    const fixed = V2_FIELDS[e[0]];
    if (!fixed || e[1] !== ' ') continue;
    // a rename or copy is followed by its source path
    if (e[0] === '2') i++;
    const rel = afterSpaces(e, fixed);
    // v2 says `.` where v1 said ` ` (unchanged on that side)
    if (rel) entries.push([e.slice(2, 4).replace(/\./g, ' '), rel]);
  }
  for (const rel of untracked.split('\0')) if (rel) entries.push(['??', rel]);
  const files: Record<string, string> = {};
  let n = 0;
  let more = false;
  for (const [xy, rel] of entries) {
    if (skip(rel)) continue;
    if (++n > TREE_MAX) {
      more = true;
      break;
    }
    let sig = xy;
    try {
      const st = fs.statSync(path.join(top, rel));
      sig += `:${st.size}:${st.mtimeMs}`;
    } catch {
      sig += ':gone';
    }
    files[rel] = sig;
  }
  return { top, head: head || null, files, ...(more ? { more: true } : {}) };
}

/** the commit a merge in progress is merging in (stopped on a conflict, or `--no-commit`), or null */
export function mergeHead(top: string): string | null {
  return run(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], top) || null;
}

/**
 * The newest merges (at most `max`) whose result for `rel` — a path from the
 * repo root — differs from one of their parents' versions, newest first, with
 * those parents. Empty outside a repo, without history, or when git does not
 * answer.
 */
export function mergesTouching(top: string, rel: string, max: number): { commit: string; parents: string[] }[] {
  const out = run(['log', '--merges', '--full-history', `-n${max}`, '--format=%H %P', '--', `:(literal)${rel}`], top);
  return (out ?? '')
    .split('\n')
    .map((l) => l.trim().split(/\s+/).filter(Boolean))
    .filter((p) => p.length > 2)
    .map(([commit, ...parents]) => ({ commit, parents }));
}

/** a file as commit `rev` holds it, `rel` from the repo root, byte for byte; null when it has none (or a shallow clone lacks the commit) */
export function fileAt(top: string, rev: string, rel: string): string | null {
  return runRaw(['cat-file', 'blob', `${rev}:${rel}`], top);
}

/**
 * Paths (relative to the repo root) that changed between two tree states:
 * dirtied, edited again, cleaned or committed in between — every way a turn
 * can change a file, Bash and subagents included.
 */
export function treeChanges(before: TreeState, now: TreeState, skipDirs: string[] = []): string[] {
  if (before.top !== now.top) return [];
  const skip = under(now.top, skipDirs);
  const out = new Set<string>();
  for (const [p, sig] of Object.entries(now.files)) if (before.files[p] !== sig) out.add(p);
  for (const p of Object.keys(before.files)) if (!(p in now.files)) out.add(p);
  if (before.head && now.head && before.head !== now.head) {
    const raw = runRaw(['diff', '--name-only', '-z', before.head, now.head], now.top);
    for (const p of raw?.split('\0') ?? []) if (p && !skip(p)) out.add(p);
  }
  return [...out].sort();
}

export interface FileCommit {
  hash: string;
  date: string;
  subject: string;
  body: string;
}

/** how far back a file's history is read for its earlier names */
const HISTORY_MAX = 200;

/**
 * A file's commits, newest first (the first `max`), and the names it had
 * before git renames — relative to `relTo` (the project), the current one
 * included. One git process for both: `--follow` walks the path back through
 * renames, and the name-status of each commit says what it was called then.
 * A step recorded `a.ts`; after `git mv a.ts b.ts` that history is `b.ts`'s.
 * Empty outside a repo or when git does not answer in time.
 */
export function fileHistory(cwd: string, file: string, max = 15, relTo = cwd): { commits: FileCommit[]; names: string[] } {
  const raw = exec(['log', `-n${HISTORY_MAX}`, '--follow', '-M', '--name-status', '-z', '--format=%x1e%h%x1f%as%x1f%s%x1f%b%x1f', '--', file], cwd);
  if (!raw) return { commits: [], names: [] };
  const commits: FileCommit[] = [];
  const seen = new Set<string>();
  for (const rec of raw.split('\x1e')) {
    if (!rec.trim()) continue;
    const [hash, date, subject = '', body = '', rest = ''] = rec.split('\x1f');
    if (commits.length < max) commits.push({ hash, date, subject, body: body.trim() });
    const parts = rest.split('\0').map((p) => p.replace(/^\n+/, ''));
    for (let i = 0; i < parts.length; i++) {
      // `R087 old new` / `C… old new` carry two paths, every other status one
      const n = /^[RC]\d*$/.test(parts[i]) ? 2 : /^[AMDTU]$/.test(parts[i]) ? 1 : 0;
      for (let k = 1; k <= n && i + k < parts.length; k++) if (parts[i + k]) seen.add(parts[i + k]);
      i += n;
    }
  }
  // git names paths from the repo's root; the store, from the project's
  let names = [...seen];
  if (names.some((p) => p !== file)) {
    const top = repoRoot(cwd);
    const real = (p: string) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    const base = top ? path.relative(real(top), real(relTo)).split(path.sep).join('/') : '';
    if (base) names = names.map((p) => path.posix.relative(base, p)).filter((p) => p && !p.startsWith('..'));
  }
  return { commits, names };
}

/** the names a file had before git renames (see fileHistory); [] outside a repo */
export function pastNames(cwd: string, file: string, relTo = cwd): string[] {
  return fileHistory(cwd, file, 0, relTo).names;
}

/** the branch work lands on: origin's HEAD, else a local main/master; null when unknown */
export function defaultBranch(cwd: string): string | null {
  const remote = run(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], cwd);
  if (remote) return remote;
  for (const b of ['main', 'master']) {
    if (run(['rev-parse', '--verify', '--quiet', `refs/heads/${b}`], cwd) !== null) return b;
  }
  return null;
}

export interface TaskCommit {
  hash: string;
  date: string;
  subject: string;
  /** reachable from the default branch — the work has landed */
  landed: boolean;
}

/**
 * Commits whose message names a task id — a `Dolly-Task:` trailer or the id in
 * prose — on any branch, newest first. The evidence a reviewer wants before
 * closing: did this work actually land? [] outside a repo.
 */
export function commitsNaming(cwd: string, id: string, max = 5): TaskCommit[] {
  const out = run(['log', '--all', '--topo-order', `-n${max}`, '-F', `--grep=${id}`, '--format=%h%x1f%as%x1f%s'], cwd);
  if (!out) return [];
  const base = defaultBranch(cwd);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [hash, date, subject = ''] = line.split('\x1f');
      // --is-ancestor answers by exit code: 0 → '' (landed), 1 → null
      const landed = base ? run(['merge-base', '--is-ancestor', hash, base], cwd) !== null : false;
      return { hash, date, subject, landed };
    });
}
