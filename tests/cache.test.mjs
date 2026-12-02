// The task cache (core/taskcache.ts): a per-machine copy of what dolly derives
// from each task's files. Disposable — whatever happens to it, every command
// answers exactly what the files say; only slower.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { FUTURE_SLACK_MS, foldWindow } from '../dist/core/log.js';
import { storeProblems } from '../dist/core/problems.js';
import { Store } from '../dist/core/store.js';
import { cacheDir, cacheStatus, clearCache } from '../dist/core/taskcache.js';
import { addStep, createTask, reload, setStatus, updateSpec } from '../dist/core/task.js';
import { sandbox } from './helpers.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** files changed this recently are not kept by the cache (RACY_MS) */
const SETTLE_MS = 3300;

function dolly(sb, args, { env = {}, input } = {}) {
  return execFileSync(process.execPath, [CLI, ...args], {
    cwd: sb.dir,
    input: input ?? '',
    encoding: 'utf8',
    env: { ...process.env, DOLLY_DIR: sb.store, DOLLY_USER: 'tester', NO_COLOR: '1', DOLLY_NO_UPDATE_CHECK: '1', ...env },
  });
}

const cacheFile = (sb) => path.join(cacheDir(sb.store), 'tasks.json');

/** a store with the shapes that matter: steps with bodies, a cross-mention, a broken task */
function seed() {
  const sb = sandbox();
  const store = Store.open();
  const a = createTask(store, { title: 'Parser rewrite', specShort: 'rewrite the parser' });
  setStatus(store, reload(store, a), 'working');
  addStep(store, reload(store, a), { summary: 'split the lexer out', files: ['src/lexer.ts', 'src/parser.ts'], detail: '## Why\n\nthe lexer was 2k lines' });
  const b = createTask(store, { title: 'Error messages' });
  addStep(store, reload(store, b), { summary: `follows up ${a.meta.id}`, files: ['src/parser.ts'], detail: `builds on ${a.meta.id}` });
  setStatus(store, reload(store, b), 'validating');
  const c = createTask(store, { title: 'Old work' });
  updateSpec(store, reload(store, c), { full: 'the full spec, v2', reason: 'clarified' });
  // a task whose record cannot be read: it must stay reported as broken
  const broken = path.join(store.tasksDir, 'zzzzzzzz-broken');
  fs.mkdirSync(path.join(broken, 'context'), { recursive: true });
  fs.writeFileSync(path.join(broken, 'log.jsonl'), '{"v":2,"at":"2026-01-01T00:00:00Z","by":"x","c":1,"log":"orphan"}\n');
  fs.writeFileSync(path.join(broken, 'context', 'steps.jsonl'), '');
  return { sb, a: reload(store, a), b: reload(store, b), c: reload(store, c) };
}

/** everything the cache feeds, as the CLI prints it */
function outputs(sb, ids, env = {}) {
  const payload = JSON.stringify({ session_id: 'cache-test-1', hook_event_name: 'SessionStart' });
  return {
    board: dolly(sb, ['board'], { env }),
    boardJson: dolly(sb, ['board', '--json'], { env }),
    context: dolly(sb, ['context', ids.a], { env }),
    contextB: dolly(sb, ['context', ids.b, '--json'], { env }),
    recall: dolly(sb, ['recall', 'lexer'], { env }),
    why: dolly(sb, ['why', 'src/parser.ts'], { env }),
    start: dolly(sb, ['hook', 'session-start'], { env, input: payload }),
    statusline: dolly(sb, ['statusline'], { env, input: payload }),
  };
}

test('a warm cache answers exactly what the files say, for every command it feeds', async (t) => {
  const { sb, a, b } = seed();
  t.after(sb.cleanup);
  await sleep(SETTLE_MS);
  const ids = { a: a.meta.id, b: b.meta.id };
  const truth = outputs(sb, ids, { DOLLY_NO_CACHE: '1' });
  assert.ok(!fs.existsSync(cacheFile(sb)), 'DOLLY_NO_CACHE keeps nothing');
  const cold = outputs(sb, ids);
  const st = cacheStatus(sb.store);
  // (a task whose files the first command just re-rendered is not kept yet)
  assert.ok(st && st.current && st.entries >= 3, `the cache holds the settled task dirs: ${JSON.stringify(st)}`);
  const warm = outputs(sb, ids);
  assert.deepEqual(cold, truth);
  assert.deepEqual(warm, truth);
  // what the cache does not hold is still found: the broken task, the mention
  assert.match(warm.board, /zzzzzzzz-broken/);
  assert.match(warm.context, new RegExp(`Mentioned by other tasks[\\s\\S]*${ids.b}`));
  // doctor's view never goes through the cache, and agrees with it
  assert.deepEqual(storeProblems(Store.open()), storeProblems(Store.open()));
  assert.ok(storeProblems(Store.open()).some((p) => /zzzzzzzz-broken/.test(p.file)));
});

test('a file changed behind the cache, in place and to the same size, is read again', async (t) => {
  const { sb, a, c } = seed();
  t.after(sb.cleanup);
  await sleep(SETTLE_MS);
  dolly(sb, ['context', a.meta.id]); // warm, mention index included
  assert.doesNotMatch(dolly(sb, ['context', a.meta.id]), new RegExp(`Mentioned by[\\s\\S]*${c.meta.id}`));
  // c's spec starts naming a: same length, same file, rewritten in place
  const spec = path.join(c.dir, 'context', 'spec.md');
  const raw = fs.readFileSync(spec, 'utf8');
  const next = raw.replace('the full spec, v2', `see ${a.meta.id} . v2`.padEnd('the full spec, v2'.length, ' '));
  assert.equal(next.length, raw.length);
  const fd = fs.openSync(spec, 'r+');
  fs.writeSync(fd, next, 0, 'utf8');
  fs.closeSync(fd);
  assert.match(dolly(sb, ['context', a.meta.id]), new RegExp(`Mentioned by other tasks[\\s\\S]*${c.meta.id}`));
  // an event appended straight to a log (a merge, a teammate's pull) is folded in
  fs.appendFileSync(path.join(a.dir, 'log.jsonl'), `${JSON.stringify({ v: 2, at: new Date().toISOString(), by: 'bob', c: 99, set: { title: 'Parser rewrite, merged' } })}\n`);
  assert.match(dolly(sb, ['board']), /Parser rewrite, merged/);
});

test('a deleted, garbled, foreign or misshapen cache changes no output', async (t) => {
  const { sb, a, b } = seed();
  t.after(sb.cleanup);
  await sleep(SETTLE_MS);
  const ids = { a: a.meta.id, b: b.meta.id };
  const truth = outputs(sb, ids, { DOLLY_NO_CACHE: '1' });
  outputs(sb, ids);
  const good = JSON.parse(fs.readFileSync(cacheFile(sb), 'utf8'));

  fs.rmSync(cacheDir(sb.store), { recursive: true, force: true });
  assert.deepEqual(outputs(sb, ids), truth, 'deleted');

  fs.writeFileSync(cacheFile(sb), '{"format":1,"build":"x","entr');
  assert.deepEqual(outputs(sb, ids), truth, 'half-written');

  // another build's cache, holding a lie under keys that still match
  const lie = structuredClone(good);
  for (const e of Object.values(lie.entries)) if (e.meta) e.meta.title = 'FROM ANOTHER BUILD';
  fs.writeFileSync(cacheFile(sb), JSON.stringify({ ...lie, build: 'some-other-build' }));
  assert.deepEqual(outputs(sb, ids), truth, 'another build');

  // this build's, with entries that do not have the shape dolly writes
  const bad = structuredClone(good);
  for (const e of Object.values(bad.entries)) {
    if (e.meta) e.meta.id = '../../escape';
    if (e.d) e.d.files = 'not a list';
  }
  fs.writeFileSync(cacheFile(sb), JSON.stringify(bad));
  assert.deepEqual(outputs(sb, ids), truth, 'misshapen');
});

test('an event stamped ahead counts the moment its time comes, cached or not', async (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const store = Store.open();
  const task = createTask(store, { title: 'Clock skew' });
  // a teammate's clock runs ahead: their event reads as the future for a while
  const ahead = Date.now() + FUTURE_SLACK_MS + 6500;
  const at = new Date(ahead).toISOString().replace(/\.\d{3}Z$/, 'Z');
  fs.appendFileSync(path.join(task.dir, 'log.jsonl'), `${JSON.stringify({ v: 2, at, by: 'skewed', c: 50, log: '\n- `2026` @skewed: from the future' })}\n`);
  const updated = () => JSON.parse(dolly(sb, ['board', '--json'])).tasks[0].updated;
  await sleep(SETTLE_MS);
  const before = updated(); // derived and kept: its window ends when the event comes due
  assert.notEqual(before, at, 'a future stamp is not the newest activity yet');
  assert.equal(updated(), before, 'and the kept entry says the same');
  await sleep(Math.max(0, ahead - FUTURE_SLACK_MS - Date.now()) + 300);
  assert.equal(updated(), at, 'once due it counts, without anything on disk changing');
  assert.equal(JSON.parse(dolly(sb, ['board', '--json'], { env: { DOLLY_NO_CACHE: '1' } })).tasks[0].updated, at);
});

test('the fold window is bounded by the stamps that are still ahead', () => {
  const now = Date.parse('2026-06-01T00:00:00Z');
  const ev = (at) => ({ v: 2, at, by: 'x', c: 1 });
  const base = { v: 2, at: '2026-05-01T00:00:00Z', by: 'x', base: { meta: { updated: '2026-05-01T00:00:00Z' }, body: '' } };
  const w = foldWindow([base, ev('2026-05-31T00:00:00Z'), ev('2026-06-01T05:00:00Z'), ev('2026-06-01T03:00:00Z')], now);
  assert.equal(w.from, Date.parse('2026-05-31T00:00:00Z') - FUTURE_SLACK_MS);
  assert.equal(w.until, Date.parse('2026-06-01T03:00:00Z') - FUTURE_SLACK_MS);
  assert.deepEqual(foldWindow([base], Date.parse('2026-04-01T00:00:00Z')), { from: -Infinity, until: Date.parse('2026-05-01T00:00:00Z') - FUTURE_SLACK_MS });
});

test('the cache stays out of a store whose .gitignore does not cover .local/', async (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const store = Store.open();
  createTask(store, { title: 'Ignored or not' });
  const ignore = path.join(sb.store, '.gitignore');
  fs.writeFileSync(ignore, fs.readFileSync(ignore, 'utf8').replace(/^\.local\/\n/m, ''));
  await sleep(SETTLE_MS);
  assert.equal(Store.open().loadTasks().length, 1);
  assert.ok(!fs.existsSync(cacheDir(sb.store)), 'nothing written where git would see it');
  fs.appendFileSync(ignore, '.local/\n');
  Store.open().loadTasks();
  assert.ok(fs.existsSync(path.join(cacheDir(sb.store), 'tasks.json')));
  assert.equal(clearCache(sb.store), true);
  assert.ok(!fs.existsSync(cacheDir(sb.store)));
  assert.equal(Store.open().loadTasks()[0].meta.title, 'Ignored or not', 'and it is rebuilt from the files');
});

test('a warm board, session start and statusline do not re-read the store', async (t) => {
  // the regression this guards: every command folding every task's log and
  // checking both its renderings, three times over. Relative, so it holds on
  // any machine: warm must be well under a store-wide re-derivation.
  const sb = sandbox();
  t.after(sb.cleanup);
  const store = Store.open();
  const proto = createTask(store, { title: 'Prototype task for the scale test' });
  setStatus(store, reload(store, proto), 'working');
  // a task with some history, so deriving it costs what a real one does
  for (let i = 0; i < 40; i++) addStep(store, reload(store, proto), { summary: `step ${i}: ${'decided this and that '.repeat(4)}`, files: [`src/f${i}.ts`, 'src/core.ts'], detail: `body ${i}\n\n${'notes on why, and what was rejected. '.repeat(20)}` });
  const id = proto.meta.id;
  const abc = '23456789bcdfghjkmnpqrstvwxyz';
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (let i = 0; i < 600; i++) {
    let nid = '';
    while (nid.length < 8) nid += abc[Math.floor(Math.random() * abc.length)];
    const dir = path.join(store.tasksDir, `${nid}${path.basename(proto.dir).slice(8)}`);
    fs.cpSync(proto.dir, dir, { recursive: true });
    for (const f of walk(dir)) fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replaceAll(id, nid));
  }
  await sleep(SETTLE_MS);
  const payload = JSON.stringify({ session_id: 'scale-1' });
  const time = (args, env = {}, input = '') => {
    const runs = [];
    for (let i = 0; i < 3; i++) {
      const t0 = process.hrtime.bigint();
      dolly(sb, args, { env, input });
      runs.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    return runs.sort((x, y) => x - y)[1];
  };
  dolly(sb, ['board']); // warm it
  // what any command costs before it touches the store: node and the modules
  const floor = time(['--version']);
  for (const [args, input] of [[['board'], ''], [['hook', 'session-start'], payload], [['statusline'], payload]]) {
    const cold = time(args, { DOLLY_NO_CACHE: '1' }, input) - floor;
    const warm = time(args, {}, input) - floor;
    t.diagnostic(`${args.join(' ')}: warm ${warm.toFixed(0)} ms, re-derived ${cold.toFixed(0)} ms past ${floor.toFixed(0)} ms startup`);
    assert.ok(warm * 2.5 < cold, `${args.join(' ')}: warm ${warm.toFixed(0)} ms vs re-derived ${cold.toFixed(0)} ms past startup (${floor.toFixed(0)} ms)`);
  }
});

test('a warm session start costs about what a warm board does, in a repo whose store is committed', async (t) => {
  // the regression this guards: a conversation that already has a task takes
  // a git snapshot of the working tree at session start, and that snapshot
  // walked every directory of the store — at 5k tasks it cost more than the
  // board did. Relative, so it holds on any machine: what session start adds
  // to the board's work is a few git processes, whatever the store's size.
  const sb = sandbox();
  t.after(sb.cleanup);
  process.env.DOLLY_SESSION_ID = 'scale-2';
  const store = Store.open();
  const proto = createTask(store, { title: 'Prototype task for the snapshot test' });
  setStatus(store, reload(store, proto), 'working');
  addStep(store, reload(store, proto), { summary: 'one step', files: ['src/a.ts'], detail: 'why' });
  delete process.env.DOLLY_SESSION_ID;
  const id = proto.meta.id;
  const abc = '23456789bcdfghjkmnpqrstvwxyz';
  for (let i = 0; i < 2000; i++) {
    let nid = '';
    while (nid.length < 8) nid += abc[Math.floor(Math.random() * abc.length)];
    fs.cpSync(proto.dir, path.join(store.tasksDir, `${nid}${path.basename(proto.dir).slice(8)}`), { recursive: true });
  }
  const genv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e.c', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e.c' };
  const git = (...a) => execFileSync('git', a, { cwd: sb.dir, env: genv, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(sb.dir, 'README'), 'x\n');
  git('add', '-A');
  git('commit', '-qm', 'store');
  await sleep(SETTLE_MS);
  const env = { DOLLY_SESSION_ID: 'scale-2' };
  const time = (run) => {
    const runs = [];
    for (let i = 0; i < 5; i++) {
      const t0 = process.hrtime.bigint();
      run();
      runs.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    return runs.sort((x, y) => x - y)[2];
  };
  dolly(sb, ['board'], { env }); // warm it
  assert.match(dolly(sb, ['hook', 'session-start'], { env, input: '{}' }), new RegExp(`This conversation’s task: ${id}|This conversation’s task: \\w{8}`), 'the conversation has a task, so the snapshot is taken');
  const floor = time(() => dolly(sb, ['--version'], { env }));
  const gitCall = time(() => git('rev-parse', '--show-toplevel'));
  const board = time(() => dolly(sb, ['board'], { env })) - floor;
  const start = time(() => dolly(sb, ['hook', 'session-start'], { env, input: '{}' })) - floor;
  t.diagnostic(`warm past ${floor.toFixed(0)} ms startup: board ${board.toFixed(0)} ms, session start ${start.toFixed(0)} ms; one git call ${gitCall.toFixed(0)} ms`);
  assert.ok(start < board * 1.25 + gitCall * 4, `session start ${start.toFixed(0)} ms vs board ${board.toFixed(0)} ms past startup (${floor.toFixed(0)} ms), git ${gitCall.toFixed(0)} ms a call`);
});
