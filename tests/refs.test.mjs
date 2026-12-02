// Refs on writes. A write lands on whatever its ref resolves to, and any
// 3-letter word is a subsequence of some title: `status billing working`
// reopened a finished task nobody meant. Writes take a name — id, slug, exact
// title, a whole word only one title has — and refuse a guess with the
// candidates; reads still guess, and say which task they took.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { AmbiguousRef, LooseRef, Store } from '../dist/core/store.js';
import { createTask, logSection, reload, setStatus, stepEntries } from '../dist/core/task.js';
import { applyReindex } from '../dist/reindex.js';
import { sandbox } from './helpers.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

function run(cwd, args, { input, env = {} } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: { ...process.env, DOLLY_USER: 'tester', NO_COLOR: '1', DOLLY_NO_UPDATE_CHECK: '1', ...env },
  });
  return { out: r.stdout ?? '', err: r.stderr ?? '', code: r.status };
}

function board() {
  const store = Store.open();
  const build = createTask(store, { title: 'Build dolly: agent memory and task planning' });
  setStatus(store, build, 'done');
  const docker = createTask(Store.open(), { title: 'Docker compose for local dev' });
  const memo = createTask(Store.open(), { title: 'Memo command' });
  const daily = createTask(Store.open(), { title: 'Daily memo digest' });
  return { build, docker, memo, daily };
}

test('a write refuses a ref that only resembles a task, and names the candidates and the id to use', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const { build } = board();

  const r = run(sb.dir, ['status', 'billing', 'working']);
  assert.equal(r.code, 1);
  assert.match(r.err, /"billing" does not name a task/);
  assert.match(r.err, new RegExp(`${build.meta.id} "Build dolly: agent memory and task planning"`));
  assert.match(r.err, new RegExp(`Re-run with the id \\(${build.meta.id}\\)`));
  assert.equal(reload(Store.open(), build).meta.status, 'done', 'the finished task was not reopened');

  const step = run(sb.dir, ['step', 'bilding', '-m', 'x']);
  assert.equal(step.code, 1);
  assert.equal(reload(Store.open(), build).meta.steps, 0, 'nothing logged on a guess');
});

test('a write takes an exact id, a 4+ char id prefix, the slug, the exact title, or a word only one title has', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const { docker, memo } = board();
  const s = Store.open();
  assert.equal(s.resolveMatch(docker.meta.id, 'write').match, 'id');
  assert.equal(s.resolve(docker.meta.id.slice(0, 4), 'write').meta.id, docker.meta.id);
  assert.equal(s.resolveMatch('docker-compose-for-local-dev', 'write').match, 'slug');
  assert.equal(s.resolveMatch('memo  COMMAND', 'write').match, 'title', 'case and spacing do not matter');
  assert.equal(s.resolve('memo command', 'write').meta.id, memo.meta.id);
  const word = s.resolveMatch('docker', 'write');
  assert.deepEqual([word.task.meta.id, word.match], [docker.meta.id, 'word']);
  assert.equal(s.resolve('local dev', 'write').meta.id, docker.meta.id, 'a run of whole words');
  assert.throws(() => s.resolve('dock', 'write'), LooseRef, 'part of a word is a guess');
  assert.throws(() => s.resolve('compose local', 'write'), LooseRef, 'words out of their order are a guess');
});

test('a word two titles share is ambiguous on a write; a read still takes the clear winner and says so', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const { memo, daily } = board();
  const s = Store.open();
  assert.throws(() => s.resolve('memo', 'write'), (err) => err instanceof AmbiguousRef && err.candidates.length === 2);
  const read = s.resolveMatch('memo');
  assert.deepEqual([read.task.meta.id, read.match], [memo.meta.id, 'closest'], 'a title prefix still wins a read');
  assert.equal(s.resolveMatch('digest').task.meta.id, daily.meta.id);

  const r = run(sb.dir, ['context', 'billing']);
  assert.equal(r.code, 0);
  assert.match(r.out, /^# \S+ · Build dolly/);
  assert.match(r.err, /"billing" → \S+ Build dolly: agent memory and task planning \(closest match/);
  assert.doesNotMatch(run(sb.dir, ['context', 'docker']).err, /closest match/, 'a name needs no note');
});

test('step, status and spec take a multi-word ref: the status is the last word, -m ends the ref', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const store = Store.open();
  const real = createTask(store, { title: 'Real task one' });
  createTask(Store.open(), { title: 'Real other thing' });

  const step = run(sb.dir, ['step', 'real', 'task', 'one', '-m', 'did the thing']);
  assert.equal(step.code, 0, step.err);
  assert.match(logSection(reload(Store.open(), real)), /did the thing/);

  const status = run(sb.dir, ['status', 'real', 'task', 'one', 'validating', '--note', 'check it']);
  assert.equal(status.code, 0, status.err);
  assert.equal(reload(Store.open(), real).meta.status, 'validating');

  const bad = run(sb.dir, ['status', 'real', 'task', 'one']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /unknown status "one"/, 'a missing status is said, never read as part of the ref');

  const spec = run(sb.dir, ['spec', 'real', 'task', 'one', '--short', 'NEW-SHORT']);
  assert.equal(spec.code, 0, spec.err);
  assert.match(reload(Store.open(), real).body, /NEW-SHORT/);
});

test('MCP writes refuse a fuzzy ref; MCP reads note which task they took', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const { build } = board();
  const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const r = spawnSync(process.execPath, [CLI, 'mcp'], {
    cwd: sb.dir,
    input: [
      call(1, 'dolly_status_set', { ref: 'billing', status: 'working' }),
      call(2, 'dolly_step_add', { ref: 'billing', summary: 'x' }),
      call(3, 'dolly_context', { ref: 'billing', brief: true }),
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
    encoding: 'utf8',
    env: { ...process.env, DOLLY_USER: 'tester', NO_COLOR: '1' },
  });
  const replies = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  const text = (i) => replies[i].result.content[0].text;
  assert.equal(replies[0].result.isError, true);
  assert.match(text(0), /does not name a task/);
  assert.match(text(0), new RegExp(build.meta.id));
  assert.equal(replies[1].result.isError, true);
  assert.match(text(2), /closest to \S+ "Build dolly/);
  assert.equal(reload(Store.open(), build).meta.status, 'done');
});

test('reindex --apply --into a fuzzy ref is refused before anything is imported', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const { build } = board();
  const seg = { index: 1, uuid: 'turn-1', at: '2026-11-01T10:00:00Z', endedAt: '2026-11-01T10:05:00Z', prompt: 'do', assistantTexts: ['Did it, with a summary long enough.'], workChain: [], files: ['src/a.ts'], commands: [], tools: {}, sidechains: 0, thinking: [] };
  const tr = { sessionId: 'sess-1', title: 'T', file: 'f', cwd: sb.dir, branch: '', startedAt: '', endedAt: '', segments: [seg], skipped: 0, tools: {} };
  assert.throws(() => applyReindex(Store.open(), tr, { into: 'billing' }), LooseRef);
  assert.equal(stepEntries(build.dir).length, 0);
});
