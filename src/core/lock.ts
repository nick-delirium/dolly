/**
 * One writer at a time per store.
 *
 * Every write is read-modify-write of the task's logs, and the step number
 * comes from what is already there — so two writers that overlap (parallel
 * subagents, an MCP call beside a hook, two Stop hooks for one turn) both read
 * step N, both write N+1, and one log line is lost. A lock per task would need
 * every caller to re-read under it; a lock per store, taken BEFORE the command
 * loads anything, makes every load fresh by construction.
 *
 * The lock is `.local/write.lock`, created atomically with its owner already
 * inside (a hard link of a written temp file, or an O_EXCL create where the
 * filesystem has no hard links). Its first line keeps the pre-1.1 shape
 * `<pid> <label>` so an older dolly on the same machine still reads a live
 * pid; the second line is `{host, nonce, at}`.
 *
 * Exclusive means four things:
 *  - ownership: a release, a heartbeat or a pre-write check acts only when the
 *    file still holds OUR nonce — a holder that was stolen from never deletes
 *    the thief's lock, and finds out before it writes ({@link assertLocksHeld});
 *  - stealing is serialised: judging a holder dead and removing its file are
 *    one step under `write.lock.steal`, so two waiters can never both clear a
 *    dead lock and both walk in (the race the old re-read + rm had);
 *  - a live holder on this machine is never stolen from, however long it
 *    takes; a holder on another machine (a bind mount, NFS) is judged by its
 *    heartbeat, because its pid means nothing here;
 *  - Ctrl-C, SIGTERM and SIGHUP release it on the way out.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forgetRunMemo, waiting } from './run.js';

/** gitignored, per-machine state inside a store: locks, session boundaries, the task cache */
export function localDir(storeRoot: string): string {
  return path.join(storeRoot, '.local');
}

const WAIT_MS = 10_000;
/** a holder on another host whose heartbeat stopped this long ago is gone */
const STALE_MS = 120_000;
const HEARTBEAT_MS = 15_000;
/** an O_EXCL lock file still empty after this was abandoned mid-create */
const CREATING_MS = 5_000;
/** a steal marker older than this belongs to a stealer that died */
const STEAL_STALE_MS = 10_000;

const sleeper = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms: number) => Atomics.wait(sleeper, 0, 0, ms);

/**
 * Test seams: `noLink` behaves as on a filesystem without hard links;
 * `stealPauseMs` widens the window between judging a holder dead and removing
 * its file, which is where an unserialised steal lets two writers in.
 */
export const lockInternals = { noLink: false, stealPauseMs: 0, waitMs: WAIT_MS };

const HOST = os.hostname();

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: exists, owned by someone else
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class StoreLocked extends Error {
  constructor(file: string, holder: string) {
    super(
      `the store is busy — ${holder} has held ${file} for over ${WAIT_MS / 1000}s; retry, or delete the file if that process is gone`,
    );
    this.name = 'StoreLocked';
  }
}

export class LockLost extends Error {
  constructor(file: string) {
    super(`lost the store lock ${file} to another process (held too long?) — nothing was written; retry`);
    this.name = 'LockLost';
  }
}

interface Owner {
  pid: number;
  host: string;
  /** identity of one acquisition; a pre-1.1 lock's whole text stands in for it */
  nonce: string;
  label: string;
}

function ownerText(pid: number, label: string, nonce: string): string {
  return `${pid} ${label.replace(/\s+/g, ' ')}\n${JSON.stringify({ host: HOST, nonce, at: new Date().toISOString() })}\n`;
}

function parseOwner(raw: string): Owner | null {
  const [first = '', second = ''] = raw.split('\n');
  const pid = Number(first.trim().split(/\s+/)[0]);
  if (!first.trim() || !Number.isInteger(pid)) return null;
  const label = first.trim().slice(String(pid).length).trim();
  try {
    const o = JSON.parse(second);
    if (o && typeof o.nonce === 'string' && typeof o.host === 'string') return { pid, host: o.host, nonce: o.nonce, label };
  } catch {
    /* a pre-1.1 lock: one line, always written on this machine */
  }
  return { pid, host: HOST, nonce: raw.trim(), label };
}

function readOr(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** codes a filesystem without hard links answers link() with */
const LINKLESS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK', 'EXDEV']);

/** O_EXCL create with the content written before anyone may judge it */
function createExcl(file: string, content: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(file, 'wx');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  try {
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

function tryCreate(file: string, content: string, nonce: string): boolean {
  if (lockInternals.noLink) return createExcl(file, content);
  // write the owner first, then link it into place: link() is atomic and
  // fails on an existing name, so the lock never exists without its owner
  const tmp = `${file}.${process.pid}.${nonce}`;
  fs.writeFileSync(tmp, content);
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    if (code === 'EEXIST') return false;
    if (LINKLESS.has(code)) return createExcl(file, content);
    throw err;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function isStale(owner: Owner | null, ageMs: number): boolean {
  if (!owner) return ageMs > CREATING_MS;
  if (owner.host === HOST) return !alive(owner.pid);
  return ageMs > STALE_MS;
}

/**
 * Remove a lock judged dead — but only if it is still the one judged. The
 * re-read and the removal happen under `write.lock.steal`, which only
 * stealers take, so no other stealer can clear it and acquire in between.
 */
function steal(file: string, judged: string): void {
  const marker = `${file}.steal`;
  if (!createExcl(marker, `${process.pid}\n`)) {
    try {
      if (Date.now() - fs.statSync(marker).mtimeMs > STEAL_STALE_MS) fs.rmSync(marker, { force: true });
    } catch {
      /* the other stealer finished */
    }
    sleep(2 + Math.floor(Math.random() * 5));
    return;
  }
  try {
    if (readOr(file) === judged) {
      if (lockInternals.stealPauseMs) sleep(lockInternals.stealPauseMs);
      fs.rmSync(file, { force: true });
    }
  } finally {
    fs.rmSync(marker, { force: true });
  }
}

interface Held {
  depth: number;
  nonce: string;
  timer: NodeJS.Timeout;
}

const held = new Map<string, Held>();

function ours(file: string, nonce: string): boolean {
  const raw = readOr(file);
  return raw !== null && parseOwner(raw)?.nonce === nonce;
}

function acquire(storeRoot: string, label: string, waitMs = lockInternals.waitMs): string {
  const file = path.join(localDir(storeRoot), 'write.lock');
  const h = held.get(file);
  if (h) {
    h.depth++;
    return file;
  }
  // inside a hook, time spent waiting on another writer counts against its budget
  return waiting(() => take(file, label, waitMs));
}

function take(file: string, label: string, waitMs: number): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const nonce = crypto.randomBytes(8).toString('hex');
  const content = ownerText(process.pid, label, nonce);
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (tryCreate(file, content, nonce)) {
      register(file, nonce);
      // what this command derived before it held the lock may be out of date
      forgetRunMemo();
      return file;
    }
    const raw = readOr(file);
    let age = 0;
    try {
      age = Date.now() - fs.statSync(file).mtimeMs;
    } catch {
      continue; // released between our attempt and our look
    }
    if (raw === null) continue;
    const owner = parseOwner(raw);
    if (isStale(owner, age)) {
      steal(file, raw);
      continue;
    }
    if (Date.now() > deadline) {
      throw new StoreLocked(file, owner ? `pid ${owner.pid}${owner.label ? ` (${owner.label})` : ''}${owner.host !== HOST ? ` on ${owner.host}` : ''}` : 'a process');
    }
    sleep(15 + Math.floor(Math.random() * 20));
  }
}

function register(file: string, nonce: string): void {
  // the heartbeat is what tells a waiter on another host this holder is
  // alive; it fires whenever the holder's event loop gets a turn
  const timer = setInterval(() => {
    try {
      if (ours(file, nonce)) {
        const now = new Date();
        fs.utimesSync(file, now, now);
      }
    } catch {
      /* best effort: a missed beat only matters after STALE_MS */
    }
  }, HEARTBEAT_MS);
  timer.unref();
  held.set(file, { depth: 1, nonce, timer });
  if (held.size === 1) installSignalHandlers();
}

function drop(file: string): void {
  const h = held.get(file);
  if (!h) return;
  clearInterval(h.timer);
  held.delete(file);
  try {
    if (ours(file, h.nonce)) fs.rmSync(file, { force: true });
  } catch {
    /* already gone */
  }
  if (!held.size) removeSignalHandlers();
}

function release(file: string): void {
  const h = held.get(file);
  if (!h) return;
  if (h.depth > 1) {
    h.depth--;
    return;
  }
  drop(file);
}

/**
 * Throws {@link LockLost} when a lock this process holds was taken over by
 * another one. Writers call it right before they append, so a holder that
 * was judged gone (its heartbeat stalled on another host) stops instead of
 * writing beside the new owner. A process holding no lock — a library caller,
 * a test — is not checked.
 */
export function assertLocksHeld(): void {
  for (const [file, h] of held) if (!ours(file, h.nonce)) throw new LockLost(file);
}

const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function onSignal(sig: NodeJS.Signals): void {
  for (const file of [...held.keys()]) drop(file);
  removeSignalHandlers();
  // with our handler gone, the default action ends the process the way the
  // signal meant to (exit status 128+n, which a shell reports correctly)
  try {
    process.kill(process.pid, sig);
  } catch {
    process.exit(128 + (os.constants.signals[sig] ?? 1));
  }
}

function installSignalHandlers(): void {
  for (const s of SIGNALS) {
    try {
      process.on(s, onSignal);
    } catch {
      /* a platform without this signal */
    }
  }
}

function removeSignalHandlers(): void {
  for (const s of SIGNALS) process.removeListener(s, onSignal);
}

// a command that calls process.exit() mid-write never reaches `finally`
process.on('exit', () => {
  for (const file of [...held.keys()]) drop(file);
});

/** the store lock as `dolly doctor` reports it */
export interface LockState {
  file: string;
  /** null: no lock file */
  holder: { pid: number; host: string; label: string; here: boolean } | null;
  present: boolean;
  ageMs: number;
  /** its holder is gone (same host, dead pid; another host, no heartbeat; never written) */
  dead: boolean;
  /** a steal marker left behind by a stealer that died */
  strayMarker: boolean;
}

export function lockState(storeRoot: string): LockState {
  const file = path.join(localDir(storeRoot), 'write.lock');
  const marker = `${file}.steal`;
  let strayMarker = false;
  try {
    strayMarker = Date.now() - fs.statSync(marker).mtimeMs > STEAL_STALE_MS;
  } catch {
    /* none */
  }
  const raw = readOr(file);
  if (raw === null) return { file, holder: null, present: false, ageMs: 0, dead: false, strayMarker };
  let ageMs = 0;
  try {
    ageMs = Date.now() - fs.statSync(file).mtimeMs;
  } catch {
    /* released while looking */
  }
  const owner = parseOwner(raw);
  return {
    file,
    holder: owner ? { pid: owner.pid, host: owner.host, label: owner.label, here: owner.host === HOST } : null,
    present: true,
    ageMs,
    dead: isStale(owner, ageMs),
    strayMarker,
  };
}

/**
 * Clear what a dead writer left: its lock — taken and released the way any
 * writer would, so a live holder is never touched — and a stale steal marker.
 */
export function clearDeadLock(storeRoot: string): string[] {
  const out: string[] = [];
  const before = lockState(storeRoot);
  if (before.strayMarker) {
    fs.rmSync(`${before.file}.steal`, { force: true });
    out.push('removed a stale write.lock.steal');
  }
  if (before.present && before.dead) {
    withStoreLock(storeRoot, 'doctor --fix', () => undefined);
    out.push(`removed the dead lock${before.holder ? ` (pid ${before.holder.pid}${before.holder.label ? `, ${before.holder.label}` : ''})` : ''}`);
  }
  return out;
}

/** run `fn` holding the store's write lock; reentrant within one process */
export function withStoreLock<T>(storeRoot: string, label: string, fn: () => T): T {
  const file = acquire(storeRoot, label);
  try {
    return fn();
  } finally {
    release(file);
  }
}

/**
 * Run `fn` under the lock if it can be had within `waitMs`; otherwise run
 * `busy` and do not wait longer. For work that can be left to the next
 * command — a hook must never hold its host up waiting on another writer.
 */
export function withStoreLockOr<T>(storeRoot: string, label: string, fn: () => T, busy: () => T, waitMs: number): T {
  let file: string;
  try {
    file = acquire(storeRoot, label, waitMs);
  } catch (err) {
    if (err instanceof StoreLocked) return busy();
    throw err;
  }
  try {
    return fn();
  } finally {
    release(file);
  }
}

export async function withStoreLockAsync<T>(storeRoot: string, label: string, fn: () => Promise<T>): Promise<T> {
  const file = acquire(storeRoot, label);
  try {
    return await fn();
  } finally {
    release(file);
  }
}
