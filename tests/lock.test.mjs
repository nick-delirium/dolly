// run alone (`node --test tests/lock.test.mjs`) this file must still never touch the real home
import "./isolate.mjs";
// The store lock is exclusive: a steal is serialised, a release only removes
// its own lock, a live holder is never stolen from, and a filesystem without
// hard links still locks.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { assertLocksHeld, lockInternals, withStoreLock } from '../dist/core/lock.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOCK_MODULE = process.env.DOLLY_LOCK_MODULE ?? pathToFileURL(path.join(HERE, '..', 'dist', 'core', 'lock.js')).href;

const tmpStore = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-lock-')));
const lockFile = (root) => path.join(root, '.local', 'write.lock');
/** a pid that existed and is gone */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

// each worker runs every round when the harness opens it, and marks the
// critical section with an O_EXCL file: a second writer inside fails to
// create it, and says so
const WORKER = `
import fs from 'node:fs';
import path from 'node:path';
const [mod, root, id, rounds] = process.argv.slice(1);
const lock = await import(mod);
const { withStoreLock } = lock;
// hold the window between "that holder is dead" and removing its file open
// a little: an unserialised steal then lets a second writer in nearly every round
if (lock.lockInternals) lock.lockInternals.stealPauseMs = 2;
const sync = path.join(root, 'sync');
const nap = new Int32Array(new SharedArrayBuffer(4));
for (let r = 0; r < Number(rounds); r++) {
  while (!fs.existsSync(path.join(sync, 'go-' + r))) Atomics.wait(nap, 0, 0, 1);
  withStoreLock(root, 'w' + id, () => {
    let mine = false;
    try { fs.writeFileSync(path.join(sync, 'inside'), id, { flag: 'wx' }); mine = true; }
    catch { fs.appendFileSync(path.join(sync, 'overlap'), 'round ' + r + ' worker ' + id + '\\n'); }
    Atomics.wait(nap, 0, 0, 3);
    if (mine) fs.rmSync(path.join(sync, 'inside'), { force: true });
  });
  fs.writeFileSync(path.join(sync, 'done-' + r + '-' + id), '');
}
`;

test('many processes contending over a dead holder never overlap inside the lock', { timeout: 120_000 }, async (t) => {
  const root = tmpStore();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sync = path.join(root, 'sync');
  fs.mkdirSync(sync, { recursive: true });
  fs.mkdirSync(path.join(root, '.local'), { recursive: true });
  const WORKERS = 10;
  const ROUNDS = 25;
  const kids = [];
  for (let i = 0; i < WORKERS; i++) {
    kids.push(new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', WORKER, LOCK_MODULE, root, String(i), String(ROUNDS)], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      p.stderr.on('data', (d) => (err += d));
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker ${i} exited ${code}: ${err}`))));
    }));
  }
  const dead = deadPid();
  for (let r = 0; r < ROUNDS; r++) {
    // every round starts on a lock whose owner died: all ten see it at once
    // and all of them try to clear it — the race that let two walk in
    fs.writeFileSync(lockFile(root), `${dead} crashed\n`);
    fs.writeFileSync(path.join(sync, `go-${r}`), '');
    const deadline = Date.now() + 30_000;
    while (fs.readdirSync(sync).filter((f) => f.startsWith(`done-${r}-`)).length < WORKERS) {
      if (Date.now() > deadline) throw new Error(`round ${r} did not finish`);
      await new Promise((res) => setTimeout(res, 5));
    }
  }
  await Promise.all(kids);
  const overlaps = fs.existsSync(path.join(sync, 'overlap')) ? fs.readFileSync(path.join(sync, 'overlap'), 'utf8') : '';
  assert.equal(overlaps, '', 'two writers were inside the lock at once');
  assert.ok(!fs.existsSync(lockFile(root)), 'the last holder released it');
});

test('a release never removes a lock another process took over', (t) => {
  const root = tmpStore();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  withStoreLock(root, 'mine', () => {
    // judged gone while we were still working: a new owner's lock is in place
    fs.writeFileSync(lockFile(root), `${process.pid} thief\n${JSON.stringify({ host: os.hostname(), nonce: 'thief', at: '' })}\n`);
    assert.throws(() => assertLocksHeld(), /lost the store lock/, 'the old holder finds out before it writes');
  });
  assert.match(fs.readFileSync(lockFile(root), 'utf8'), /thief/, "the thief's lock is still there");
});

test('a live holder on this machine is never stolen from, however old its lock', (t) => {
  const root = tmpStore();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.local'), { recursive: true });
  // pid 1 is always alive; an hour-old mtime used to read as "wedged" and be taken
  fs.writeFileSync(lockFile(root), `1 slow\n${JSON.stringify({ host: os.hostname(), nonce: 'n1', at: '' })}\n`);
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(lockFile(root), old, old);
  lockInternals.waitMs = 200;
  t.after(() => (lockInternals.waitMs = 10_000));
  assert.throws(() => withStoreLock(root, 'me', () => assert.fail('entered beside a live holder')), /store is busy — pid 1 \(slow\)/);
  assert.match(fs.readFileSync(lockFile(root), 'utf8'), /^1 slow/);
});

test('a holder on another host is judged by its heartbeat, not its pid', (t) => {
  const root = tmpStore();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.local'), { recursive: true });
  const remote = (nonce) => `${process.pid} remote\n${JSON.stringify({ host: 'some-other-host', nonce, at: '' })}\n`;
  lockInternals.waitMs = 200;
  t.after(() => (lockInternals.waitMs = 10_000));
  // a fresh lock from elsewhere: its pid number says nothing here, so wait
  fs.writeFileSync(lockFile(root), remote('fresh'));
  assert.throws(() => withStoreLock(root, 'me', () => {}), /on some-other-host/);
  // three minutes without a heartbeat: gone
  fs.writeFileSync(lockFile(root), remote('silent'));
  const old = new Date(Date.now() - 180_000);
  fs.utimesSync(lockFile(root), old, old);
  let ran = false;
  withStoreLock(root, 'me', () => (ran = true));
  assert.ok(ran);
});

test('a dead holder from an older dolly (one-line lock) is cleared; ours keeps that first line', (t) => {
  const root = tmpStore();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.local'), { recursive: true });
  fs.writeFileSync(lockFile(root), `${deadPid()} step\n`);
  withStoreLock(root, 'status', () => {
    // an older dolly parses the pid off the first word: it must see a live one
    const first = fs.readFileSync(lockFile(root), 'utf8').split('\n')[0];
    assert.equal(first, `${process.pid} status`);
  });
  assert.ok(!fs.existsSync(lockFile(root)));
});

test('without hard links the lock falls back to an exclusive create', (t) => {
  const root = tmpStore();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  lockInternals.noLink = true;
  t.after(() => (lockInternals.noLink = false));
  withStoreLock(root, 'nolink', () => {
    assert.match(fs.readFileSync(lockFile(root), 'utf8'), /^\d+ nolink\n\{/);
    withStoreLock(root, 'nested', () => {}); // reentrant
    assert.ok(fs.existsSync(lockFile(root)));
  });
  assert.ok(!fs.existsSync(lockFile(root)));
  assert.deepEqual(fs.readdirSync(path.join(root, '.local')), [], 'no temp files left behind');
});

test('SIGTERM and SIGINT release the lock on the way out', { timeout: 30_000 }, async (t) => {
  const root = tmpStore();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const sig of ['SIGTERM', 'SIGINT']) {
    const child = spawn(process.execPath, [
      '--input-type=module', '-e',
      `const { withStoreLockAsync } = await import(${JSON.stringify(LOCK_MODULE)});
       setInterval(() => {}, 1000);
       await withStoreLockAsync(${JSON.stringify(root)}, 'held', () => { process.stdout.write('ready\\n'); return new Promise(() => {}); });`,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((res) => child.stdout.on('data', (d) => /ready/.test(String(d)) && res()));
    assert.ok(fs.existsSync(lockFile(root)));
    const code = await new Promise((res) => { child.on('exit', (c, s) => res(s)); child.kill(sig); });
    assert.equal(code, sig, 'it still dies of the signal');
    assert.ok(!fs.existsSync(lockFile(root)), `${sig} left the lock behind`);
  }
});

test('text piped to `--detail -` is read before the lock: an open pipe holds no other writer up', { timeout: 30_000 }, async (t) => {
  const root = tmpStore();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const CLI = path.join(HERE, '..', 'dist', 'cli.js');
  const env = { ...process.env, DOLLY_DIR: path.join(root, '.dolly'), DOLLY_USER: 'tester', DOLLY_NO_UPDATE_CHECK: '1', NO_COLOR: '1' };
  const id = JSON.parse(spawnSync(process.execPath, [CLI, 'new', 'Piped', '--json'], { env, encoding: 'utf8' }).stdout).id;
  // a writer whose stdin stays open (an agent that never closed the pipe)
  const slow = spawn(process.execPath, [CLI, 'step', id, '-m', 'slow', '--detail', '-'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((res) => slow.on('exit', res));
  t.after(() => slow.kill('SIGKILL'));
  await new Promise((res) => setTimeout(res, 400));
  const started = Date.now();
  const quick = spawnSync(process.execPath, [CLI, 'step', id, '-m', 'quick'], { env, encoding: 'utf8', timeout: 8000 });
  const took = Date.now() - started;
  slow.stdin.end('THE PIPED DETAIL');
  const code = await exited;
  assert.equal(quick.status, 0, quick.stderr);
  assert.ok(took < 5000, 'did not wait out the other writer');
  assert.equal(code, 0);
  const log = fs.readFileSync(path.join(root, '.dolly', 'tasks', fs.readdirSync(path.join(root, '.dolly', 'tasks'))[0], 'context', 'steps.jsonl'), 'utf8');
  assert.match(log, /THE PIPED DETAIL/);
});
