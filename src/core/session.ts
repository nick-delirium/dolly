import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './fsx.js';
import type { TreeState } from './git.js';
import { dollyHome } from './home.js';
import { localDir } from './lock.js';
import { childTimeout, waiting } from './run.js';
import { notAHuman } from './tty.js';

/**
 * Which agent conversation is running right now.
 *
 * Claude Code exports `CLAUDE_CODE_SESSION_ID`, and it is exactly the basename
 * of the session's transcript — so dolly can attribute a step to a
 * conversation, and later reopen it, without parsing anything. zcode injects
 * the same value as `CLAUDE_SESSION_ID` into hook processes. opencode exports
 * `OPENCODE_SESSION_ID` (`ses_…`) to every shell its agent runs — the same id
 * its plugin hands `dolly hook stop`, so without it a task the agent picked up
 * in opencode was never attached and its turns were never auto-logged.
 * `DOLLY_SESSION_ID` is dolly's own, set by the pi extension and the opencode
 * plugin.
 *
 * opencode goes before the Claude names: opencode launched from inside Claude
 * Code inherits `CLAUDE_CODE_SESSION_ID`, and the innermost harness is the one
 * running this command.
 *
 * With none of them (a harness that exports nothing, the long-lived MCP
 * server), the conversation is found through the process tree: see
 * {@link harnessSession}.
 */
export function currentSessionId(): string | null {
  const own = process.env.DOLLY_SESSION_ID?.trim() || process.env.DOLLIE_SESSION_ID?.trim(); // pre-rename name, still honoured
  if (own) return own;
  // the MCP server was started with the env of the session that spawned it,
  // and keeps it across /clear and resume: the process tree knows better
  if (fromTreeFirst) {
    const s = harnessSession();
    if (s) return s;
  }
  const env =
    process.env.OPENCODE_SESSION_ID?.trim() ||
    process.env.CLAUDE_CODE_SESSION_ID?.trim() ||
    process.env.CLAUDE_SESSION_ID?.trim(); // zcode hooks
  if (env) return env;
  return harnessSession();
}

let fromTreeFirst = false;

/** the MCP server: a recorded harness session beats the env it was started with */
export function preferHarnessSession(): void {
  fromTreeFirst = true;
}

/** opencode session ids are `ses_…`; Claude Code's are UUIDs */
export function isOpencodeSession(sessionId: string): boolean {
  return sessionId.startsWith('ses_');
}

/** true when dolly is being run by Claude Code itself, not by a human shell */
export function insideClaudeCode(): boolean {
  return process.env.CLAUDECODE === '1' || Boolean(process.env.CLAUDE_CODE_ENTRYPOINT);
}

/**
 * What a session id may look like before dolly hands it to `claude --resume`
 * or `opencode --session`. The ids come from the store, which anyone can
 * commit to: a recorded `--dangerously-skip-permissions` became an option of
 * the command dolly ran. Real ids (uuids, opencode's `ses_…`) start with a
 * letter or digit and hold nothing a shell or an argv parser reads specially.
 */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/;

export function isSessionId(v: unknown): v is string {
  return typeof v === 'string' && SESSION_ID.test(v);
}

/**
 * One shell word: bare when it is plainly safe, else single-quoted. Quoting
 * keeps a shell from reading the word; it does not stop a program from reading
 * `-x` as an option — that is what {@link isSessionId} is for.
 */
export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** the program that reopens a conversation: the harness it ran in */
export function resumeBin(sessionId: string): 'opencode' | 'claude' {
  return isOpencodeSession(sessionId) ? 'opencode' : 'claude';
}

/**
 * argv for reopening a conversation — refuses an id that is not one. opencode's
 * TUI has no fork (only `opencode run --fork`), so a fork of an opencode
 * session has no argv: callers check `isOpencodeSession` first.
 */
export function resumeArgs(sessionId: string, fork = false): string[] {
  if (!isSessionId(sessionId)) throw new Error(`not a session id: ${JSON.stringify(sessionId)}`);
  if (isOpencodeSession(sessionId)) return ['--session', sessionId];
  return fork ? ['--resume', sessionId, '--fork-session'] : ['--resume', sessionId];
}

/** the command that reopens a conversation, as a line a person can paste */
export function resumeCommand(sessionId: string, fork = false): string {
  return resumeArgs(sessionId, fork).reduce((cmd, a) => `${cmd} ${a === sessionId ? shellQuote(a) : a}`, resumeBin(sessionId));
}

/* --------------------------- session boundaries --------------------------- */

/**
 * When each conversation last crossed a turn boundary (session start, or the
 * end of a turn), per machine, in the store's gitignored `.local/`. A harness
 * whose turn-end payload carries no start time (zcode) still needs one to tell
 * "the agent logged a step during this turn" from "that step is older" —
 * without it both the agent's step and the auto-step got logged.
 */
function boundariesFile(storeRoot: string): string {
  return path.join(localDir(storeRoot), 'sessions.json');
}

export interface Boundary {
  /** ms epoch of the boundary */
  at: number;
  /** the task auto-log targeted at that boundary, and its step count then */
  task?: string;
  steps?: number;
}

export function sessionBoundary(storeRoot: string, session: string): Boundary | null {
  const all = readJson<Record<string, { at?: string; task?: string; steps?: number }>>(boundariesFile(storeRoot), {});
  const b = all[session];
  const at = Date.parse(b?.at ?? '');
  if (!Number.isFinite(at)) return null;
  return { at, task: b?.task, steps: typeof b?.steps === 'number' ? b.steps : undefined };
}

export function markSessionBoundary(
  storeRoot: string,
  session: string,
  extra: { task?: string; steps?: number } = {},
): void {
  const file = boundariesFile(storeRoot);
  const all = readJson<Record<string, { at: string; task?: string; steps?: number }>>(file, {});
  all[session] = { at: new Date().toISOString(), ...extra };
  // a month of conversations is plenty; the file must not grow forever
  const cutoff = Date.now() - 30 * 86_400_000;
  for (const [k, v] of Object.entries(all)) if (!(Date.parse(v?.at ?? '') > cutoff)) delete all[k];
  try {
    writeJson(file, all, { aside: true });
  } catch {
    /* best effort: a missing boundary only weakens dedup */
  }
}

/* ------------------------------ working trees ----------------------------- */

/**
 * The working tree each conversation last saw, at session start and at the
 * end of every turn — what auto-log compares against to tell whether a turn
 * changed the project, however it did (Bash, a subagent, codegen). Per
 * machine, kept for a few days and a few conversations.
 */
function treesFile(storeRoot: string): string {
  return path.join(localDir(storeRoot), 'trees.json');
}

const TREES_KEPT = 20;
const TREES_DAYS = 3;

interface KeptTree {
  at: string;
  tree: TreeState;
}

export function sessionTree(storeRoot: string, session: string): TreeState | null {
  const t = readJson<Record<string, KeptTree>>(treesFile(storeRoot), {})[session]?.tree;
  return t && typeof t === 'object' && t.files && typeof t.files === 'object' && typeof t.top === 'string' ? t : null;
}

/** keep `tree` as the conversation's baseline; null forgets it (no task, or git could not say) */
export function saveSessionTree(storeRoot: string, session: string, tree: TreeState | null): void {
  const file = treesFile(storeRoot);
  const all = readJson<Record<string, KeptTree>>(file, {});
  if (!tree && !all[session]) return;
  if (tree) all[session] = { at: new Date().toISOString(), tree };
  else delete all[session];
  const cutoff = Date.now() - TREES_DAYS * 86_400_000;
  const kept = Object.entries(all)
    .filter(([, v]) => Date.parse(v?.at ?? '') > cutoff)
    .sort((a, b) => b[1].at.localeCompare(a[1].at))
    .slice(0, TREES_KEPT);
  try {
    writeJson(file, Object.fromEntries(kept), { aside: true });
  } catch {
    /* best effort: without a baseline the next turn falls back to the transcript */
  }
}

/* ---------------------------- harness sessions ---------------------------- */

/**
 * Which conversation a dolly process belongs to when nothing exported it —
 * pi and opencode export nothing to the shell commands their agents run, and
 * the MCP server keeps the session it was started in.
 *
 * At session start the hook records the conversation under its HARNESS: the
 * nearest ancestor process that is not a shell or a launcher (npx and the
 * like). A later dolly process belongs to that conversation only if the same
 * harness process — same pid, same command line — is one of its own
 * ancestors: an agent's shell command and the MCP server both descend from
 * the harness that runs them; a second agent in another terminal does not.
 * A harness hosting several conversations at once is ambiguous and attaches
 * nothing, unless it said it runs one at a time (Claude Code's hook payload):
 * then its newest one. No match, no attach — never a guess.
 */
function harnessFile(): string {
  return path.join(dollyHome(), '.dolly', 'harness-sessions.json');
}

interface Proc {
  pid: number;
  ppid: number;
  args: string;
}

interface HarnessRecord {
  pid: number;
  args: string;
  at: string;
  /** the harness runs one conversation at a time: its newest one is current */
  exclusive?: boolean;
}

const HARNESS_DAYS = 2;
const DEPTH = 8;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'tcsh', 'csh', 'env', 'nice', 'nohup', 'timeout', 'sudo', 'doas', 'cmd.exe', 'powershell.exe', 'pwsh']);

/** a process that only launched the next one: a shell, `env`, npx and kin */
function isWrapper(p: Proc): boolean {
  const argv0 = p.args.split(/\s+/)[0] ?? '';
  const name = path.basename(argv0).replace(/^-/, '');
  if (SHELLS.has(name)) return true;
  return /(^|[\s/])(npx|npm exec|npm-cli\.js exec|pnpm (dlx|exec)|yarn (dlx|exec)|bunx)(\s|$)/.test(p.args) || /(^|\/)npm exec /.test(p.args);
}

const known = new Map<number, Proc | null>();

/**
 * One process: /proc on Linux; elsewhere one `ps -p` (a full `ps -A` listing
 * took 30–600 ms on a busy Mac). null where it cannot be read (Windows).
 */
function proc(pid: number): Proc | null {
  if (known.has(pid)) return known.get(pid)!;
  let out: Proc | null = null;
  if (process.platform !== 'win32') {
    if (fs.existsSync('/proc/self/stat')) {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
        const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
        if (Number.isInteger(ppid)) out = { pid, ppid, args };
      } catch {
        /* gone, or not ours to read */
      }
    } else {
      const timeout = childTimeout(1000);
      if (timeout > 0) {
        try {
          const line = waiting(() =>
            execFileSync('ps', ['-o', 'ppid=,args=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout, killSignal: 'SIGKILL' }),
          );
          const m = /^\s*(\d+)\s+(.*)$/.exec(line.split('\n')[0] ?? '');
          if (m) out = { pid, ppid: Number(m[1]), args: m[2].trim() };
        } catch {
          /* no ps, it hung, or the process is gone */
        }
      }
    }
  }
  known.set(pid, out);
  return out;
}

/** this process's ancestors, nearest first, read one at a time as far as `until` asks */
function walkUp(until: (p: Proc) => boolean): Proc | null {
  let pid = process.ppid;
  for (let i = 0; i < DEPTH && pid > 1; i++) {
    const p = proc(pid);
    if (!p) return null;
    if (until(p)) return p;
    pid = p.ppid;
  }
  return null;
}

/** is a process with this pid running (whatever it is now)? */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** the process running this conversation, seen from a hook it spawned */
function harnessOfThis(): Proc | null {
  return walkUp((p) => !isWrapper(p));
}

const clip = (s: string) => s.slice(0, 300);

/**
 * Session start: remember which harness runs `session`. `exclusive` — the
 * harness runs one conversation at a time (Claude Code), so a newer one
 * replaces the older ones in that process.
 */
export function recordHarnessSession(session: string, exclusive: boolean): void {
  if (!isSessionId(session)) return;
  const h = harnessOfThis();
  if (!h) return;
  const all = readJson<Record<string, HarnessRecord>>(harnessFile(), {});
  all[session] = { pid: h.pid, args: clip(h.args), at: new Date().toISOString(), ...(exclusive ? { exclusive: true } : {}) };
  const cutoff = Date.now() - HARNESS_DAYS * 86_400_000;
  for (const [k, v] of Object.entries(all)) if (!(Date.parse(v?.at ?? '') > cutoff)) delete all[k];
  try {
    writeJson(harnessFile(), all, { aside: true });
  } catch {
    /* without a record this harness's commands simply attach nothing */
  }
}

/** keep a conversation's record alive while it is in use */
export function touchHarnessSession(session: string): void {
  const all = readJson<Record<string, HarnessRecord>>(harnessFile(), {});
  if (!all[session]) return;
  all[session].at = new Date().toISOString();
  try {
    writeJson(harnessFile(), all, { aside: true });
  } catch {
    /* best effort */
  }
}

/** the conversation whose harness is one of this process's ancestors, or null */
export function harnessSession(): string | null {
  // a person at their own terminal is not inside a harness: skip the `ps`
  if (!notAHuman()) return null;
  const all = readJson<Record<string, HarnessRecord>>(harnessFile(), {});
  // a harness that has exited cannot be anyone's ancestor: most records are
  // of those, and with none alive there is no process tree to read at all
  const records = Object.entries(all).filter(([s, r]) => isSessionId(s) && r && Number.isInteger(r.pid) && typeof r.args === 'string' && alive(r.pid));
  if (!records.length) return null;
  const pids = new Set(records.map(([, r]) => r.pid));
  const harness = walkUp((p) => pids.has(p.pid) && records.some(([, r]) => r.pid === p.pid && r.args === clip(p.args)));
  if (!harness) return null;
  const mine = records.filter(([, r]) => r.pid === harness.pid && r.args === clip(harness.args));
  if (mine.length === 1) return mine[0][0];
  // several conversations under one harness: only one that runs them one at
  // a time says which is current
  if (mine.every(([, r]) => r.exclusive)) return mine.sort((a, b) => b[1].at.localeCompare(a[1].at))[0][0];
  return null;
}
