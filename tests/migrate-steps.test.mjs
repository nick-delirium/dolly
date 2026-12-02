// Store v10: `dolly migrate` moves each task's steps.md into steps.jsonl. It
// is explicit, idempotent, keeps every body byte for byte, refuses what a
// union merge wove together, and never renders over work a branch on an older
// dolly brought in through a merge.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { renderFromLog } from '../dist/core/log.js';
import { storeProblems } from '../dist/core/problems.js';
import { recall } from '../dist/core/recall.js';
import { parseStepsFile, readStepRecords, stepLogFile } from '../dist/core/steplog.js';
import { Store, storeVersion } from '../dist/core/store.js';
import { addStep, createTask, logSection, reload, stepEntries } from '../dist/core/task.js';
import { maybeAutoMigrate, migrate, versionState } from '../dist/migrate.js';
import { sandbox } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'dist', 'cli.js');
const ctx = (dir, f) => path.join(dir, 'context', f);
const read = (f) => fs.readFileSync(f, 'utf8');

function cli(cwd, args, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, DOLLY_USER: 'alice', NO_COLOR: '1', DOLLY_NO_UPDATE_CHECK: '1', ...env },
  });
}

/** every block of a task's steps renderings: `kind id` → [text, …] */
function bodiesOf(taskDir) {
  const out = new Map();
  for (const f of ['steps.md', 'steps.compacted.md']) {
    if (!fs.existsSync(ctx(taskDir, f))) continue;
    const p = parseStepsFile(read(ctx(taskDir, f)));
    assert.deepEqual(p.problems, [], `${taskDir}/${f}`);
    for (const b of p.blocks) out.set(`${b.kind} ${b.id}`, [...(out.get(`${b.kind} ${b.id}`) ?? []), b.text]);
  }
  return out;
}

/** a task the v10 migration has not reached: its steps live in steps.md only */
function unmigrate(store, task) {
  fs.rmSync(stepLogFile(task.dir), { force: true });
  const cfg = path.join(store, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(read(cfg)), version: 9 }, null, 2));
}

test("migrating a copy of this repo's own store keeps every step body byte for byte, and a second migrate does nothing", (t) => {
  const source = path.join(HERE, '..', '.dolly');
  if (!fs.existsSync(path.join(source, 'tasks'))) return;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-corpus-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = path.join(root, '.dolly');
  // a copy: the repo's own store is the corpus, never written to
  fs.cpSync(source, store, { recursive: true });
  fs.rmSync(path.join(store, '.local'), { recursive: true, force: true });
  const names = fs.readdirSync(path.join(store, 'tasks'));
  // the repo's store has itself been migrated since this test was written: take
  // the copy back to where the v10 migration starts (steps.md only, stamped 9),
  // which is lossless because steps.md is the byte-for-byte rendering of the record
  for (const n of names) unmigrate(store, { dir: path.join(store, 'tasks', n) });
  const before = new Map(names.map((n) => [n, bodiesOf(path.join(store, 'tasks', n))]));
  const files = new Map();
  for (const n of names) for (const f of ['task.md', 'context/steps.md']) files.set(`${n}/${f}`, read(path.join(store, 'tasks', n, f)));
  const env = { DOLLY_DIR: store };

  // explicit: an ordinary command only says it is waiting
  const board = cli(root, ['board'], env);
  assert.equal(board.status, 0);
  assert.match(board.stderr, /dolly migrate/);
  assert.ok(!fs.existsSync(stepLogFile(path.join(store, 'tasks', names[0]))), 'not applied unattended');

  const r = cli(root, ['migrate'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /held|left on steps\.md/);
  assert.equal(storeVersion(store), 10);
  let blocks = 0;
  for (const n of names) {
    const dir = path.join(store, 'tasks', n);
    assert.ok(fs.existsSync(stepLogFile(dir)), `${n} has steps.jsonl`);
    // the record holds every body exactly as steps.md did…
    const recorded = new Map();
    for (const rec of readStepRecords(dir).records) {
      if (rec.kind === 'step' || rec.kind === 'rollup') recorded.set(`${rec.kind} ${rec.id}`, [...(recorded.get(`${rec.kind} ${rec.id}`) ?? []), rec.text]);
    }
    assert.deepEqual(recorded, before.get(n), `${n}: bodies in steps.jsonl`);
    // …and so does its rendering
    assert.deepEqual(bodiesOf(dir), before.get(n), `${n}: bodies in the rendered steps.md`);
    blocks += recorded.size;
  }
  assert.ok(blocks > 50, `the corpus has real steps (${blocks})`);
  // nothing a person reads changed: the renderings came out byte-identical
  for (const [k, text] of files) assert.equal(read(path.join(store, 'tasks', k)), text, k);
  assert.deepEqual(storeProblems(new Store({ root: store, kind: 'env', project: root })).filter((p) => p.severity === 'error'), []);

  const again = cli(root, ['migrate'], env);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /nothing to migrate/);
  const dry = cli(root, ['migrate', '--dry-run', '--json'], env);
  assert.deepEqual(JSON.parse(dry.stdout).actions, []);
});

test('a dry run reports the steps move and writes nothing', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Dry' });
  addStep(Store.open(), reload(Store.open(), task), { summary: 's', detail: 'BODY' });
  unmigrate(sb.store, task);
  const r = migrate(Store.open(), { dryRun: true });
  assert.ok(r.actions.some((a) => a.kind === 'steps' && /1 block\(s\) → context\/steps\.jsonl/.test(a.detail)));
  assert.ok(!fs.existsSync(stepLogFile(task.dir)));
  assert.equal(storeVersion(sb.store), 9);
  assert.equal(versionState(Store.open()).unsafePending.length, 1);
});

test('a task compacted before v10 keeps its rolled-up bodies where they were, and its refs point there', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Compacted in v8' });
  unmigrate(sb.store, task);
  // the v8 shape, by hand: two bodies moved aside, one live, the rollup
  const block = (kind, id, text) => `<!-- dolly:${kind} ${id} -->\n${text}\n<!-- /dolly:${kind} ${id} -->\n`;
  const step = (n, body) => `## 000${n} · 2026-01-0${n}T00:00:00Z · @alice\n\n- task status: working\n- files: \`src/f${n}.ts\`\n\n${body}`;
  const head = read(ctx(task.dir, 'steps.md'));
  fs.writeFileSync(ctx(task.dir, 'steps.md'), `${head}\n${block('step', '0003-alice', step(3, 'BODY-THREE'))}\n${block('rollup', '0004-alice', '## 0004 · 2026-01-04T00:00:00Z · @alice\n\n- covers: steps 0001–0002\n- moved: `steps.compacted.md`\n\nROLLED-UP')}`);
  fs.writeFileSync(ctx(task.dir, 'steps.compacted.md'), `<!-- dolly steps (compacted) · task ${task.meta.id} · moved here verbatim by \`dolly compact\` -->\n# Compacted step context — x\n\n${block('step', '0001-alice', step(1, 'BODY-ONE'))}\n${block('step', '0002-alice', step(2, 'BODY-TWO'))}`);
  // and the log lines that point at them, as v8 wrote them
  fs.appendFileSync(path.join(task.dir, 'log.jsonl'), `${JSON.stringify({ v: 1, at: '2026-01-04T00:00:00Z', by: 'alice', inc: { steps: 4 }, sec: { Log: '\n\n- `2026-01-01 00:00Z` @alice: one\n  files: `src/f1.ts` · full: `steps.md#0001-alice`\n- `2026-01-03 00:00Z` @alice: three\n  full: `steps.md#0003-alice`\n\n' } })}\n`);
  const before = { live: read(ctx(task.dir, 'steps.md')), moved: read(ctx(task.dir, 'steps.compacted.md')) };

  migrate(Store.open());
  assert.equal(read(ctx(task.dir, 'steps.md')), before.live, 'steps.md byte-identical');
  assert.equal(read(ctx(task.dir, 'steps.compacted.md')), before.moved, 'steps.compacted.md byte-identical');
  const fresh = reload(Store.open(), task);
  assert.deepEqual(stepEntries(task.dir).map((e) => e.id), ['0003-alice']);
  assert.deepEqual(stepEntries(task.dir, { compacted: true }).map((e) => e.id), ['0001-alice', '0002-alice', '0003-alice']);
  // the ref to a moved body names the file it is in now; one still live does not move
  assert.match(logSection(fresh), /full: `steps\.compacted\.md#0001-alice`/);
  assert.match(logSection(fresh), /full: `steps\.md#0003-alice`/);
  const hit = recall([Store.open()], 'BODY-ONE').hits.find((h) => h.file.endsWith('steps.compacted.md'));
  assert.ok(hit);
  assert.match(read(hit.file).split('\n')[hit.line - 1], /BODY-ONE/);
  assert.match(cli(sb.dir, ['why', 'src/f1.ts'], { DOLLY_DIR: sb.store }).stdout, /steps\.compacted\.md#0001-alice/);
  // the next step and the next rollup number past everything, moved or not
  assert.equal(addStep(Store.open(), fresh, { summary: 'five', detail: 'FIVE' }), 5);
});

test('a steps.md a union merge wove together is refused and reported, never untangled by guessing', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const woven = createTask(Store.open(), { title: 'Woven' });
  const fused = createTask(Store.open(), { title: 'Fused' });
  const fine = createTask(Store.open(), { title: 'Fine' });
  addStep(Store.open(), reload(Store.open(), fine), { summary: 's', detail: 'FINE-BODY' });
  for (const task of [woven, fused, fine]) unmigrate(sb.store, task);
  const head = read(ctx(woven.dir, 'steps.md'));
  // what git's union made of two clones' step 2, verbatim from the finding
  fs.writeFileSync(ctx(woven.dir, 'steps.md'), `${head}
<!-- dolly:step 0002-bob -->
## 0002 · 2026-12-01T13:45:44Z · @bob
<!-- dolly:step 0002-alice -->
## 0002 · 2026-12-01T13:45:44Z · @alice

- task status: todo
- files: none

bob line 1
<!-- /dolly:step 0002-bob -->
alice line 1
<!-- /dolly:step 0002-alice -->
`);
  // one person's step 2 from two branches: identical markers dedupe into one block
  fs.writeFileSync(ctx(fused.dir, 'steps.md'), `${head}
<!-- dolly:step 0002-alice -->
## 0002 · 2026-12-01T13:45:44Z · @alice
## 0002 · 2026-12-01T13:46:10Z · @alice

- task status: todo
- files: none

main body
side body
<!-- /dolly:step 0002-alice -->
`);
  const wovenBefore = read(ctx(woven.dir, 'steps.md'));
  const r = migrate(Store.open());
  const held = (task) => r.actions.find((a) => a.kind === 'held' && a.task.startsWith(task.meta.id));
  assert.match(held(woven).detail, /starts inside step 0002-bob .* two blocks woven together/);
  assert.match(held(fused).detail, /holds 2 step headers — two steps fused/);
  assert.ok(!fs.existsSync(stepLogFile(woven.dir)));
  assert.equal(read(ctx(woven.dir, 'steps.md')), wovenBefore, 'untouched');
  assert.ok(fs.existsSync(stepLogFile(fine.dir)), 'the rest of the store moved');
  assert.equal(storeVersion(sb.store), 10, 'a refused task does not keep the store waiting forever');
  const probs = storeProblems(Store.open()).filter((p) => p.code === 'steps-woven');
  assert.equal(probs.length, 2, 'doctor sees both');
  // the task still works the old way until a person fixes it
  addStep(Store.open(), reload(Store.open(), woven), { summary: 'later', detail: 'LATER-BODY' });
  assert.match(read(ctx(woven.dir, 'steps.md')), /LATER-BODY/);
});

/* ------------------------------ after a merge ----------------------------- */

function repo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-oldbranch-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, DOLLY_NO_UPDATE_CHECK: '1', NO_COLOR: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e.c', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e.c' };
  delete env.DOLLY_DIR;
  delete env.DOLLY_SESSION_ID;
  delete env.CLAUDE_CODE_SESSION_ID;
  const git = (...a) => execFileSync('git', a, { cwd: dir, env, encoding: 'utf8' });
  const dolly = (user, ...a) => spawnSync(process.execPath, [CLI, ...a], { cwd: dir, env: { ...env, DOLLY_USER: user }, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README'), 'x\n');
  return { dir, git, dolly };
}

test("blocks a not-yet-migrated branch appended to steps.md are imported after the merge, not rendered away", (t) => {
  const { dir, git, dolly } = repo(t);
  const id = JSON.parse(dolly('alice', 'new', 'Mixed', '--json').stdout).id;
  dolly('alice', 'step', id, '-m', 'one', '--detail', 'ONE');
  git('add', '-A');
  git('commit', '-qm', 'one');
  // bob's branch runs an older dolly: it appends to steps.md and task.md itself
  git('checkout', '-qb', 'old');
  const taskDir = path.join(dir, '.dolly', 'tasks', fs.readdirSync(path.join(dir, '.dolly', 'tasks'))[0]);
  fs.appendFileSync(ctx(taskDir, 'steps.md'), '\n<!-- dolly:step 0002-bob -->\n## 0002 · 2026-12-01T10:00:00Z · @bob\n\n- task status: todo\n- files: `src/bob.ts`\n\nBOB-OLD-DOLLY-BODY\n<!-- /dolly:step 0002-bob -->\n');
  git('add', '-A');
  git('commit', '-qm', 'old dolly step');
  git('checkout', '-q', 'main');
  const m = spawnSync('git', [...IDENT, 'merge', '-q', 'old', '-m', 'merge'], { cwd: dir, encoding: 'utf8' });
  assert.equal(m.status, 0);

  const board = dolly('alice', 'board');
  assert.match(board.stderr, /imported 1 step block\(s\) a merge brought into steps\.md/);
  const rec = readStepRecords(taskDir).records.find((r) => r.id === '0002-bob');
  assert.ok(rec, 'in the record now');
  assert.equal(rec.from, 'steps.md');
  assert.deepEqual(rec.files, ['src/bob.ts']);
  assert.match(read(ctx(taskDir, 'steps.md')), /BOB-OLD-DOLLY-BODY/);
  // and a step after it takes a number past both
  assert.match(dolly('alice', 'step', id, '-m', 'three', '--detail', 'THREE').stdout, /^step 0003 logged/);
});

// a merge commit needs an author: these calls do not go through repo()'s env,
// and a CI runner (unlike a laptop) has no identity for git to fall back on
const IDENT = ['-c', 'user.name=merger', '-c', 'user.email=merger@example.com'];

/** main (migrated) and old (appending to steps.md itself) each log steps 2 and 3; merged, steps.md is woven */
function wovenAfterMerge(t) {
  const { dir, git, dolly } = repo(t);
  const id = JSON.parse(dolly('alice', 'new', 'Woven after merge', '--json').stdout).id;
  dolly('alice', 'step', id, '-m', 'one', '--detail', 'ONE');
  git('add', '-A');
  git('commit', '-qm', 'one');
  const taskDir = path.join(dir, '.dolly', 'tasks', fs.readdirSync(path.join(dir, '.dolly', 'tasks'))[0]);
  git('checkout', '-qb', 'old');
  for (const n of [2, 3]) {
    fs.appendFileSync(ctx(taskDir, 'steps.md'), `\n<!-- dolly:step 000${n}-bob -->\n## 000${n} · 2026-12-01T10:0${n}:00Z · @bob\n\n- task status: todo\n- files: none\n\nbob ${n} line\n<!-- /dolly:step 000${n}-bob -->\n`);
  }
  git('add', '-A');
  git('commit', '-qm', 'old dolly steps');
  git('checkout', '-q', 'main');
  for (const n of [2, 3]) dolly('alice', 'step', id, '-m', `alice ${n}`, '--detail', `alice ${n} line`);
  git('add', '-A');
  git('commit', '-qm', 'alice');
  assert.equal(spawnSync('git', [...IDENT, 'merge', '-q', 'old', '-m', 'merge'], { cwd: dir }).status, 0);
  return { dir, git, dolly, id, taskDir, merged: read(ctx(taskDir, 'steps.md')) };
}

test('a woven steps.md from a not-yet-migrated branch is held and reported; nothing renders over it', (t) => {
  const { dir, dolly, id, taskDir, merged } = wovenAfterMerge(t);
  if (!parseStepsFile(merged).problems.length) return t.skip('this git kept both sides apart; the import path covers it');
  // outside the repo (a copied store, an export): no history says what each
  // side wrote, so nothing can be recovered
  fs.renameSync(path.join(dir, '.git'), path.join(dir, '.git-away'));

  const board = dolly('alice', 'board');
  assert.equal(board.status, 0);
  assert.match(board.stderr, /steps\.md holds \d+ line\(s\) steps\.jsonl does not .* left as is/);
  assert.equal((board.stderr.match(/steps\.md holds/g) ?? []).length, 1, 'said once');
  dolly('alice', 'step', id, '-m', 'four', '--detail', 'FOUR');
  assert.equal(read(ctx(taskDir, 'steps.md')), merged, 'never rendered over');
  assert.match(read(stepLogFile(taskDir)), /FOUR/, 'new work is safe in the record');
  assert.ok(storeProblems(new Store({ root: path.join(dir, '.dolly'), kind: 'found', project: dir })).some((p) => p.code === 'steps-stray'));
});

test('in git, the same woven steps.md is recovered from the merge, the blocks no log line names included, and the repair says so', (t) => {
  const { dir, dolly, taskDir, merged } = wovenAfterMerge(t);
  if (!parseStepsFile(merged).problems.length) return t.skip('this git kept both sides apart; the import path covers it');
  const board = dolly('alice', 'board');
  assert.match(board.stderr, /recovered 2 step block\(s\) .*: 0002-bob, 0003-bob — named by no log line: 0002-bob, 0003-bob; kept, because the merged file holds them/);
  assert.doesNotMatch(board.stderr, /holds \d+ line/);
  const p = parseStepsFile(read(ctx(taskDir, 'steps.md')));
  assert.deepEqual(p.problems, []);
  for (const n of [2, 3]) assert.equal(p.blocks.find((b) => b.id === `000${n}-bob`).text, `## 000${n} · 2026-12-01T10:0${n}:00Z · @bob\n\n- task status: todo\n- files: none\n\nbob ${n} line`);
  assert.deepEqual(storeProblems(new Store({ root: path.join(dir, '.dolly'), kind: 'found', project: dir })).filter((x) => x.severity === 'error'), []);
});

test("log entries a branch without a log wrote into task.md are imported after the merge; other text is held", (t) => {
  const { dir, git, dolly } = repo(t);
  const id = JSON.parse(dolly('alice', 'new', 'Older branch', '--json').stdout).id;
  dolly('alice', 'step', id, '-m', 'first');
  git('add', '-A');
  git('commit', '-qm', 'one');
  const taskDir = path.join(dir, '.dolly', 'tasks', fs.readdirSync(path.join(dir, '.dolly', 'tasks'))[0]);
  // bob's branch is on a dolly from before log.jsonl: task.md is its record
  git('checkout', '-qb', 'v7');
  const md = read(path.join(taskDir, 'task.md'));
  fs.writeFileSync(path.join(taskDir, 'task.md'), `${md.trimEnd()}\n- \`2026-11-30 09:00Z\` @bob: BOB-V7-STEP\n  files: \`src/v7.ts\`\n`);
  git('add', '-A');
  git('commit', '-qm', 'v7 step');
  git('checkout', '-q', 'main');
  dolly('alice', 'step', id, '-m', 'ALICE-SECOND');
  git('add', '-A');
  git('commit', '-qm', 'alice');
  assert.equal(spawnSync('git', [...IDENT, 'merge', '-q', 'v7', '-m', 'merge'], { cwd: dir }).status, 0);

  const board = dolly('alice', 'board');
  assert.match(board.stderr, /imported 1 log entry a merge brought into task\.md/);
  const ctxOut = dolly('alice', 'context', id, '--brief').stdout;
  assert.match(ctxOut, /BOB-V7-STEP/);
  assert.match(ctxOut, /ALICE-SECOND/);
  assert.match(ctxOut, /3 steps/);
  assert.equal(dolly('alice', 'board').stderr, '', 'imported once, then quiet');

  // prose outside the log cannot be imported whole: held, reported, left alone
  git('add', '-A');
  git('commit', '-qm', 'imported');
  git('checkout', '-qb', 'v7b', 'v7');
  fs.writeFileSync(path.join(taskDir, 'task.md'), read(path.join(taskDir, 'task.md')).replace('## Spec\n', '## Spec\n\nBOB REWROTE THE SPEC BY HAND\n'));
  git('add', '-A');
  git('commit', '-qm', 'v7 spec edit');
  git('checkout', '-q', 'main');
  assert.equal(spawnSync('git', [...IDENT, 'merge', '-q', 'v7b', '-m', 'merge 2'], { cwd: dir }).status, 0);
  const before = read(path.join(taskDir, 'task.md'));
  const again = dolly('alice', 'board');
  assert.match(again.stderr, /task\.md holds 1 line\(s\) log\.jsonl does not .*BOB REWROTE THE SPEC/);
  dolly('alice', 'step', id, '-m', 'more');
  assert.match(read(path.join(taskDir, 'log.jsonl')), /more/);
  assert.ok(storeProblems(new Store({ root: path.join(dir, '.dolly'), kind: 'found', project: dir })).some((p) => p.code === 'task-stray'));
  assert.equal(read(path.join(taskDir, 'task.md')).includes('BOB REWROTE THE SPEC BY HAND'), true, 'the text is still there');
  assert.notEqual(before, '', 'sanity');
});

/* --------------------- a branch still on 1.0, merged later -------------------- */

/**
 * What dolly 1.0 (store v8) writes for one step, byte for byte: the block
 * appended to steps.md (md.appendBlock's layout), a v1 event — the first step
 * replacing the Log's placeholder section, later ones appending — and task.md
 * rendered from the log.
 */
function oldDollyStep(taskDir, user, n, summary, detail, at) {
  const nn = String(n).padStart(4, '0');
  const id = `${nn}-${user}`;
  const text = `## ${nn} · ${at} · @${user}\n\n- task status: todo\n- files: none\n\n${detail}`;
  const src = read(ctx(taskDir, 'steps.md'));
  const sep = src === '' ? '' : src.endsWith('\n\n') ? '' : src.endsWith('\n') ? '\n' : '\n\n';
  fs.writeFileSync(ctx(taskDir, 'steps.md'), `${src}${sep}<!-- dolly:step ${id} -->\n${text}\n<!-- /dolly:step ${id} -->\n`);
  const log = path.join(taskDir, 'log.jsonl');
  const events = read(log).trim().split('\n').map((l) => JSON.parse(l));
  const entry = `- \`${at.replace('T', ' ').replace(/:\d{2}Z$/, 'Z')}\` @${user}: ${summary}\n  full: \`steps.md#${id}\``;
  const known = events.some((e) => e.base?.meta.collaborators.includes(user) || e.add?.collaborators?.includes(user));
  const first = !events.some((e) => e.inc?.steps);
  const e = { v: 1, at, by: user, ...(known ? {} : { add: { collaborators: [user] } }), inc: { steps: 1 }, ...(first ? { sec: { Log: `\n\n${entry}\n\n` } } : { log: `\n${entry}` }) };
  fs.appendFileSync(log, `${JSON.stringify(e)}\n`);
  fs.writeFileSync(path.join(taskDir, 'task.md'), renderFromLog(taskDir));
  return { id, text };
}

/**
 * A v8 store as dolly 1.0 left it, committed on main: one task, alice's step
 * 1. Then `old` (still on 1.0) logs carol's steps, and main upgrades:
 * `dolly migrate`, then a step by bob — both unmerged.
 */
function upgradeWorld(t, carolSteps = 1) {
  const w = repo(t);
  const id = JSON.parse(w.dolly('alice', 'new', 'Export invoices', '--json').stdout).id;
  const store = path.join(w.dir, '.dolly');
  const taskDir = path.join(store, 'tasks', fs.readdirSync(path.join(store, 'tasks'))[0]);
  fs.rmSync(stepLogFile(taskDir));
  const log = path.join(taskDir, 'log.jsonl');
  fs.writeFileSync(log, `${read(log).split('\n').filter(Boolean).map((l) => JSON.stringify({ ...JSON.parse(l), v: 1 })).join('\n')}\n`);
  const cfg = path.join(store, 'config.json');
  fs.writeFileSync(cfg, `${JSON.stringify({ ...JSON.parse(read(cfg)), version: 8 }, null, 2)}\n`);
  oldDollyStep(taskDir, 'alice', 1, 'old step 1', 'd1', '2026-11-20T10:00:00Z');
  w.git('add', '-A');
  w.git('commit', '-qm', 'v8');
  w.git('checkout', '-qb', 'old');
  const carol = [];
  for (let n = 2; n < 2 + carolSteps; n++) carol.push(oldDollyStep(taskDir, 'carol', n, `old-binary step ${n} by carol`, `carol detail ${n} unique-marker`, `2026-11-2${n}T10:00:00Z`));
  w.git('add', '-A');
  w.git('commit', '-qm', 'v8 work');
  w.git('checkout', '-q', 'main');
  assert.equal(w.dolly('bob', 'migrate').status, 0);
  assert.equal(w.dolly('bob', 'step', id, '-m', 'new step by bob', '--detail', 'bob detail').status, 0);
  w.git('add', '-A');
  w.git('commit', '-qm', 'v10');
  const woven = () => parseStepsFile(read(ctx(taskDir, 'steps.md'))).problems.length > 0;
  const steps = () => read(stepLogFile(taskDir));
  const problems = () => storeProblems(new Store({ root: store, kind: 'found', project: w.dir }));
  return { ...w, id, store, taskDir, carol, woven, steps, problems };
}

/** the woven file is recovered: every body whole, in the record and rendered, and nothing left to report */
function assertRecovered(w, out) {
  assert.match(out.stderr, new RegExp(`recovered ${w.carol.length} step block\\(s\\) a merge wove into steps\\.md, whole, from the merge's parents in git`));
  assert.doesNotMatch(out.stderr, /holds \d+ line\(s\)/);
  const recs = readStepRecords(w.taskDir).records;
  for (const c of w.carol) {
    const rec = recs.find((r) => r.id === c.id);
    assert.ok(rec, `${c.id} is in steps.jsonl`);
    assert.equal(rec.text, c.text, `${c.id}: the body dolly 1.0 wrote, byte for byte`);
    assert.equal(rec.from, 'steps.md');
  }
  const p = parseStepsFile(read(ctx(w.taskDir, 'steps.md')));
  assert.deepEqual(p.problems, [], 'steps.md re-rendered whole');
  for (const c of w.carol) assert.equal(p.blocks.find((b) => b.id === c.id)?.text, c.text);
  assert.ok(p.blocks.some((b) => /^0002-bob~/.test(b.id)) && p.blocks.some((b) => b.id === '0001-alice'));
  // task.md: carol's log lines came in through log.jsonl, and it renders
  assert.equal(read(path.join(w.taskDir, 'task.md')), renderFromLog(w.taskDir));
  for (const c of w.carol) assert.match(read(path.join(w.taskDir, 'task.md')), new RegExp(`full: \`steps\\.md#${c.id}\``));
  assert.match(read(path.join(w.taskDir, 'task.md')), new RegExp(`^steps: ${2 + w.carol.length}$`, 'm'));
  assert.deepEqual(w.problems(), [], 'doctor finds nothing');
  assert.equal(w.dolly('bob', 'board').stderr, '', 'done once, then quiet');
}

test('a step a dolly 1.0 branch logged is recovered from git when the merge wove it into steps.md, byte for byte', (t) => {
  const w = upgradeWorld(t);
  w.git('merge', '-q', 'old', '-m', 'merge');
  if (!w.woven()) return t.skip('this git kept both sides apart; the import path covers it');
  const before = w.steps();
  // never from a hook: it runs inside someone else's turn
  assert.equal(spawnSync(process.execPath, [CLI, 'hook', 'session-start'], { cwd: w.dir, input: '{}', env: { ...process.env, DOLLY_USER: 'bob', DOLLY_DIR: '' } }).status, 0);
  assert.equal(w.steps(), before, 'session start left it alone');
  assertRecovered(w, w.dolly('bob', 'board'));
});

test('a merge still in progress (MERGE_HEAD) is recovered from its two sides, every old-branch step of it', (t) => {
  const w = upgradeWorld(t, 2);
  w.git('merge', '-q', '--no-commit', '--no-ff', 'old');
  if (!w.woven()) return t.skip('this git kept both sides apart; the import path covers it');
  const out = w.dolly('bob', 'board');
  assert.match(out.stderr, /\(MERGE_HEAD\): 0002-carol, 0003-carol/);
  assertRecovered(w, out);
});

test('the other direction: the 1.0 clone merges the upgraded branch, then upgrades and migrates', (t) => {
  const w = upgradeWorld(t);
  w.git('checkout', '-q', 'old');
  w.git('merge', '-q', 'main', '-m', 'merge main into old');
  if (!w.woven()) return t.skip('this git kept both sides apart; the import path covers it');
  const out = w.dolly('carol', 'migrate');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /recovered 1 step block\(s\) a merge wove into steps\.md/);
  assertRecovered(w, { stderr: out.stdout });
  assert.match(w.dolly('carol', 'migrate').stdout, /nothing to migrate/, 'and a second migrate has nothing left');
});

test('two clones that each repair the same merge write byte-identical step records', (t) => {
  const w = upgradeWorld(t, 2);
  w.git('merge', '-q', 'old', '-m', 'merge');
  if (!w.woven()) return t.skip('this git kept both sides apart; the import path covers it');
  const clones = ['c1', 'c2'].map((name) => {
    const dir = path.join(w.dir, '..', `${path.basename(w.dir)}-${name}`);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    execFileSync('git', ['clone', '-q', w.dir, dir]);
    return dir;
  });
  const recordsIn = (dir) => {
    const env = { ...process.env, DOLLY_USER: path.basename(dir), DOLLY_DIR: '', NO_COLOR: '1', DOLLY_NO_UPDATE_CHECK: '1' };
    assert.match(spawnSync(process.execPath, [CLI, 'board'], { cwd: dir, env, encoding: 'utf8' }).stderr, /recovered 2 step block/);
    return read(path.join(dir, path.relative(w.dir, stepLogFile(w.taskDir))));
  };
  const [a, b] = clones.map(recordsIn);
  assert.equal(a, b);
  assertRecovered(w, w.dolly('bob', 'board'));
  assert.equal(w.steps(), a, 'and the same lines here');
});

test('doctor offers the recovery as a fix, and --fix leaves the store clean', (t) => {
  const w = upgradeWorld(t);
  w.git('merge', '-q', 'old', '-m', 'merge');
  if (!w.woven()) return t.skip('this git kept both sides apart; the import path covers it');
  const findings = () => JSON.parse(w.dolly('bob', 'doctor', '--json').stdout).groups.flatMap((g) => g.findings.map((f) => ({ ...f, group: g.id })));
  const stray = findings().filter((f) => f.code === 'steps-stray');
  assert.ok(stray.length, 'reported');
  assert.ok(stray.some((f) => /recover the step bodies a merge wove into/.test(f.fix ?? '')), JSON.stringify(stray));
  assert.ok(!w.steps().includes('0002-carol'), 'doctor alone changes nothing');
  const fix = w.dolly('bob', 'doctor', '--fix');
  assert.match(fix.stdout, /recovered 1 step block/);
  assert.deepEqual(findings().filter((f) => f.group === 'renderings' && f.severity !== 'ok' && f.severity !== 'info'), []);
  assertRecovered(w, { stderr: fix.stdout });
});

test('text the merged branches never held keeps the file held, exactly as before, and nothing is imported', (t) => {
  const w = upgradeWorld(t);
  w.git('merge', '-q', 'old', '-m', 'merge');
  if (!w.woven()) return t.skip('this git kept both sides apart; the import path covers it');
  fs.appendFileSync(ctx(w.taskDir, 'steps.md'), 'a note typed in by hand after the merge\n');
  const held = read(ctx(w.taskDir, 'steps.md'));
  const records = w.steps();
  const out = w.dolly('bob', 'board');
  assert.match(out.stderr, /steps\.md holds 5 line\(s\) steps\.jsonl does not .* left as is/);
  assert.equal((out.stderr.match(/steps\.md holds/g) ?? []).length, 1, 'said once');
  assert.doesNotMatch(out.stderr, /recovered/);
  assert.equal(w.steps(), records, 'all or nothing: no record written');
  assert.equal(read(ctx(w.taskDir, 'steps.md')), held, 'never rendered over');
  assert.match(w.dolly('bob', 'board').stderr, /steps\.md holds 5 line/, 'still reported on the next command');
});

/** dolly 1.0's `compact`, for one block: out of steps.md (md.removeBlock's layout), onto the end of steps.compacted.md */
function oldDollyMove(taskDir, id) {
  const steps = read(ctx(taskDir, 'steps.md'));
  const start = `<!-- dolly:step ${id} -->`;
  const end = `<!-- /dolly:step ${id} -->`;
  const a = steps.indexOf(start);
  const b = steps.indexOf(end) + end.length;
  const text = steps.slice(a + start.length, b - end.length).trim();
  fs.writeFileSync(ctx(taskDir, 'steps.md'), `${steps.slice(0, a).replace(/\n{2,}$/, '\n\n')}${steps.slice(b).replace(/^\n+/, '')}`);
  const file = ctx(taskDir, 'steps.compacted.md');
  const src = fs.existsSync(file) ? read(file) : `<!-- dolly steps (compacted) · moved here verbatim by \`dolly compact\` -->\n# Compacted step context — Export invoices\n`;
  const sep = src.endsWith('\n\n') ? '' : src.endsWith('\n') ? '\n' : '\n\n';
  fs.writeFileSync(file, `${src}${sep}${start}\n${text}\n${end}\n`);
}

test('a woven steps.compacted.md is recovered the same way, its blocks recorded as compacted', (t) => {
  const w = repo(t);
  const id = JSON.parse(w.dolly('alice', 'new', 'Export invoices', '--json').stdout).id;
  const store = path.join(w.dir, '.dolly');
  const taskDir = path.join(store, 'tasks', fs.readdirSync(path.join(store, 'tasks'))[0]);
  fs.rmSync(stepLogFile(taskDir));
  const log = path.join(taskDir, 'log.jsonl');
  fs.writeFileSync(log, `${read(log).split('\n').filter(Boolean).map((l) => JSON.stringify({ ...JSON.parse(l), v: 1 })).join('\n')}\n`);
  const cfg = path.join(store, 'config.json');
  fs.writeFileSync(cfg, `${JSON.stringify({ ...JSON.parse(read(cfg)), version: 8 }, null, 2)}\n`);
  // on 1.0: two steps, the first compacted away
  oldDollyStep(taskDir, 'alice', 1, 'one', 'd1', '2026-11-20T10:00:00Z');
  oldDollyStep(taskDir, 'alice', 2, 'two', 'd2', '2026-11-21T10:00:00Z');
  oldDollyMove(taskDir, '0001-alice');
  w.git('add', '-A');
  w.git('commit', '-qm', 'v8');
  // still on 1.0: carol's step, compacted away too
  w.git('checkout', '-qb', 'old');
  const carol = oldDollyStep(taskDir, 'carol', 3, 'carol three', 'carol detail compacted-marker', '2026-11-22T10:00:00Z');
  oldDollyMove(taskDir, carol.id);
  w.git('add', '-A');
  w.git('commit', '-qm', 'v8 compact');
  // upgraded: migrate, then compact step 2
  w.git('checkout', '-q', 'main');
  assert.equal(w.dolly('bob', 'migrate').status, 0);
  const c = spawnSync(process.execPath, [CLI, 'compact', id, '--through', '2', '--keep', '0', '--save', '--file', '-'], { cwd: w.dir, input: '### State\n\nROLLED UP\n', encoding: 'utf8', env: { ...process.env, DOLLY_USER: 'bob', DOLLY_DIR: '', NO_COLOR: '1', DOLLY_NO_UPDATE_CHECK: '1' } });
  assert.equal(c.status, 0, c.stderr);
  w.git('add', '-A');
  w.git('commit', '-qm', 'v10 compact');
  w.git('merge', '-q', 'old', '-m', 'merge');
  if (!parseStepsFile(read(ctx(taskDir, 'steps.compacted.md'))).problems.length) return t.skip('this git kept both sides apart; the import path covers it');

  const out = w.dolly('bob', 'board');
  assert.match(out.stderr, /recovered 1 step block\(s\) a merge wove into steps\.compacted\.md/);
  const recs = readStepRecords(taskDir).records;
  assert.equal(recs.find((r) => r.id === carol.id).text, carol.text);
  assert.ok(recs.some((r) => r.kind === 'moved' && r.covers.includes(carol.id)), 'recorded as compacted');
  const p = parseStepsFile(read(ctx(taskDir, 'steps.compacted.md')));
  assert.deepEqual(p.problems, []);
  assert.deepEqual(p.blocks.map((b) => b.id), ['0001-alice', '0002-alice', carol.id]);
  assert.equal(p.blocks[2].text, carol.text);
  assert.deepEqual(storeProblems(new Store({ root: store, kind: 'found', project: w.dir })).filter((x) => x.severity === 'error'), []);
  assert.equal(w.dolly('bob', 'board').stderr, '');
});

test('the steps renderings re-render after a merge that only reordered them', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Lagging' });
  addStep(Store.open(), reload(Store.open(), task), { summary: 's', detail: 'BODY' });
  const want = read(ctx(task.dir, 'steps.md'));
  fs.rmSync(ctx(task.dir, 'steps.md'));
  const acts = maybeAutoMigrate(Store.open());
  assert.ok(acts.some((a) => /steps\.md re-rendered from steps\.jsonl/.test(a.detail)));
  assert.equal(read(ctx(task.dir, 'steps.md')), want);
});
