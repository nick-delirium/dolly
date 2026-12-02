// Hooks and the statusline run inside someone else's agent, on every turn and
// render. Whatever git, gh or the harness does, they must come back within the
// hook budget (core/run.ts HOOK_BUDGET_MS), exit 0, and never reach for the
// network.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { HOOK_BUDGET_MS } from '../dist/core/run.js';
import { Store } from '../dist/core/store.js';
import { createTask, linkSession, reload, saveTask, setStatus } from '../dist/core/task.js';
import { sandbox } from './helpers.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
/** node's own startup and dolly's module load, on a slow machine */
const STARTUP_SLACK_MS = 2500;

/** a bin dir whose `git`, `gh` and `ps` hang — and record that they were asked */
function hangingTools(t) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-hang-'));
  const log = path.join(bin, 'calls.log');
  for (const name of ['git', 'gh', 'ps']) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\nexec sleep 30\n`, { mode: 0o755 });
  }
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  return { bin, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '') };
}

/** a store with a working task this session wrote to, and no pinned identity */
function rig(t, session) {
  const sb = sandbox();
  t.after(sb.cleanup);
  const store = Store.open();
  const task = createTask(store, { title: 'Budgeted' });
  setStatus(store, reload(store, task), 'working');
  const fresh = reload(store, task);
  linkSession(fresh, session);
  saveTask(fresh);
  return sb;
}

function timed(sb, bin, args, input) {
  const env = { ...process.env, DOLLY_DIR: sb.store, PATH: `${bin}${path.delimiter}${process.env.PATH}`, DOLLY_NO_UPDATE_CHECK: '1' };
  delete env.DOLLY_USER; // identity is resolved, as it is for anyone who never pinned one
  const t0 = Date.now();
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd: sb.dir, input, encoding: 'utf8', env, timeout: 30_000 });
  return { ...res, ms: Date.now() - t0 };
}

test('hooks and the statusline come back within the budget when git, gh and ps hang', (t) => {
  const session = 'budget-session-1';
  const sb = rig(t, session);
  const tools = hangingTools(t);
  const payload = JSON.stringify({ session_id: session, hook_event_name: 'SessionStart' });
  for (const args of [['hook', 'session-start'], ['statusline'], ['hook', 'stop']]) {
    const r = timed(sb, tools.bin, args, payload);
    assert.equal(r.status, 0, `${args.join(' ')} exited ${r.status}: ${r.stderr}`);
    assert.ok(r.ms < HOOK_BUDGET_MS + STARTUP_SLACK_MS, `${args.join(' ')} took ${r.ms} ms`);
  }
  assert.doesNotMatch(tools.calls(), /^gh /m, 'no hook asks GitHub who the user is');
});

test('a hook whose stdin is never closed still returns', async (t) => {
  const sb = rig(t, 'open-pipe-1');
  const env = { ...process.env, DOLLY_DIR: sb.store, DOLLY_NO_UPDATE_CHECK: '1' };
  for (const args of [['hook', 'stop'], ['hook', 'session-start'], ['statusline']]) {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: sb.dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.write('{"session_id":"open-pipe-1"'); // half a payload, and the pipe left open
    const t0 = Date.now();
    const code = await new Promise((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), 20_000);
      child.on('exit', (c) => {
        clearTimeout(kill);
        resolve(c);
      });
    });
    child.stdin.destroy();
    assert.equal(code, 0, `${args.join(' ')} was killed or failed`);
    assert.ok(Date.now() - t0 < HOOK_BUDGET_MS + STARTUP_SLACK_MS, `${args.join(' ')} waited on the pipe`);
  }
});

test('a hook that fails, even through fail(), exits 0 and prints nothing for the host', (t) => {
  const sb = rig(t, 'fails-1');
  const env = { ...process.env, DOLLY_DIR: sb.store, DOLLY_NO_UPDATE_CHECK: '1' };
  const r = spawnSync(process.execPath, [CLI, 'hook', 'no-such-hook'], { cwd: sb.dir, input: '{}', encoding: 'utf8', env });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /unknown hook/, 'a person running it by hand still sees why');
  // a statusline over a store it cannot make sense of: still a line, still 0
  fs.writeFileSync(path.join(sb.store, 'config.json'), '{ not json');
  const s = spawnSync(process.execPath, [CLI, 'statusline'], { cwd: sb.dir, input: '{}', encoding: 'utf8', env });
  assert.equal(s.status, 0);
  assert.doesNotMatch(s.stdout + s.stderr, /\bat .*\.js:\d+/, 'no stack trace');
});

test('an agent-run command never asks gh either; the git answer is kept for the hooks', (t) => {
  const sb = rig(t, 'who-1');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-gh-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const log = path.join(bin, 'gh.log');
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "$*" >> "${log}"\necho octocat\n`, { mode: 0o755 });
  const gitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-gitcfg-'));
  t.after(() => fs.rmSync(gitHome, { recursive: true, force: true }));
  fs.writeFileSync(path.join(gitHome, 'config'), '[user]\n\temail = 12345+gitlogin@users.noreply.github.com\n');
  const env = { ...process.env, DOLLY_DIR: sb.store, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GIT_CONFIG_GLOBAL: path.join(gitHome, 'config'), DOLLY_NO_UPDATE_CHECK: '1' };
  delete env.DOLLY_USER;
  const who = JSON.parse(execFileSync(process.execPath, [CLI, 'whoami', '--json'], { cwd: sb.dir, encoding: 'utf8', env }));
  assert.equal(who.user, 'gitlogin');
  assert.equal(who.source, 'git');
  execFileSync(process.execPath, [CLI, 'statusline'], { cwd: sb.dir, input: '{}', encoding: 'utf8', env });
  execFileSync(process.execPath, [CLI, 'hook', 'session-start'], { cwd: sb.dir, input: '{}', encoding: 'utf8', env });
  assert.ok(!fs.existsSync(log), `gh was asked: ${fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''}`);
});
