/**
 * What one invocation of dolly shares across its parts.
 *
 * A CLI process is one command, so what it derives from the store — where the
 * store is, its scanned tasks, who the user is — can be reused for the rest of
 * it, as long as it has not written since (`fsx.writeGeneration`). The MCP
 * server counts each request as one command. Off unless an entry point turns
 * it on: a library caller (a test importing dist/) always reads fresh,
 * because nothing tells it when another process wrote.
 *
 * A hook or the statusline runs inside someone else's agent, on every turn or
 * render, and may only cost it so much: under a budget, every child process
 * and lock wait gets at most what is left of it.
 */
import { writeGeneration } from './fsx.js';

let memoOn = false;
let oneShot = false;
const memo = new Map<string, { gen: number; value: unknown }>();

/**
 * Turn the memo on. `oneShot`: this process is a single command that exits
 * when done (the CLI), so a cache can be saved once on the way out; the MCP
 * server is not one, and forgets the memo at every request instead.
 */
export function enableRunMemo(opts: { oneShot: boolean }): void {
  memoOn = true;
  oneShot = opts.oneShot;
}

/** a single command that ends with the process: what it keeps can be saved as it exits */
export function oneShotRun(): boolean {
  return memoOn && oneShot;
}

/**
 * Forget everything memoised. Taking the store lock calls it: a command reads
 * what is on disk once it holds the lock, not what it saw before — another
 * writer may have finished in between.
 */
export function forgetRunMemo(): void {
  memo.clear();
}

/** `compute()`, or what it returned earlier in this command if nothing was written since */
export function runMemo<T>(key: string, compute: () => T): T {
  if (!memoOn) return compute();
  const gen = writeGeneration();
  const hit = memo.get(key);
  if (hit && hit.gen === gen) return hit.value as T;
  const value = compute();
  // computing may itself write (a cache file, an index entry): key on after
  memo.set(key, { gen: writeGeneration(), value });
  return value;
}

/**
 * The hook budget: how long a hook or the statusline may spend WAITING on
 * anything outside itself — stdin, child processes (git, ps), the store lock.
 * Stdin gets at most HOOK_STDIN_MS of it, a child process HOOK_CHILD_MS, a
 * lock wait HOOK_LOCK_MS, and nothing waits once it is spent. Its own work
 * (reading the store: tens of ms warm) comes on top and is not cut short —
 * counting it would make a loaded machine skip git and log less, not finish
 * sooner. Asserted by tests/hooks-budget.test.mjs with git, gh and ps hanging.
 */
export const HOOK_BUDGET_MS = 3000;
export const HOOK_STDIN_MS = 500;
export const HOOK_CHILD_MS = 1000;
/** how long a hook waits for another writer's lock before leaving the work to the next turn */
export const HOOK_LOCK_MS = 1000;

let budget = Infinity;
let spent = 0;

export function startBudget(ms = HOOK_BUDGET_MS): void {
  budget = ms;
  spent = 0;
}

/** inside a hook or the statusline: no network, no waiting on anyone for long */
export function underBudget(): boolean {
  return budget !== Infinity;
}

/** ms of waiting left; Infinity outside a budget */
export function budgetLeft(): number {
  return budget - spent;
}

/** record time spent waiting (a child process, a lock, stdin) */
export function spend(ms: number): void {
  if (underBudget() && ms > 0) spent += ms;
}

/**
 * How long a child process may run: `cap` normally, under a budget the
 * smaller of HOOK_CHILD_MS and what is left — 0 means do not start it.
 */
export function childTimeout(cap: number): number {
  if (!underBudget()) return cap;
  return Math.max(0, Math.min(cap, HOOK_CHILD_MS, budgetLeft()));
}

/** how long to wait for the store lock: `cap`, or less under a budget */
export function lockWait(cap: number): number {
  if (!underBudget()) return cap;
  return Math.max(0, Math.min(cap, HOOK_LOCK_MS, budgetLeft()));
}

/** run a child process (or anything that waits), counting what it took against the budget */
export function waiting<T>(fn: () => T): T {
  const t0 = Date.now();
  try {
    return fn();
  } finally {
    spend(Date.now() - t0);
  }
}
