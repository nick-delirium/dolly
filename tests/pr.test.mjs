// `dolly pr`: a task as a PR description, from the store alone; `--create`
// hands it to `gh pr create` — only on the flag, only with an exact ref, and
// off a terminal only with --yes. `gh` here is always a fake on PATH.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { startPlan } from '../dist/core/plan.js';
import { Store } from '../dist/core/store.js';
import { addStep, createTask, reload, setCriterion, setStatus, updateSpec } from '../dist/core/task.js';
import { sandbox } from './helpers.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

function run(cwd, args, env = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, DOLLY_USER: 'tester', NO_COLOR: '1', DOLLY_NO_UPDATE_CHECK: '1', ...env },
  });
  return { out: r.stdout ?? '', err: r.stderr ?? '', code: r.status };
}

/** a `gh` that records its argv and the body file it was handed, then exits FAKE_GH_EXIT */
function fakeGh(dir) {
  const bin = path.join(dir, 'fakebin');
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(dir, 'gh.log');
  fs.writeFileSync(
    path.join(bin, 'gh'),
    [
      '#!/bin/sh',
      ': > "$FAKE_GH_LOG"',
      'prev=""',
      'for a in "$@"; do',
      '  printf "%s\\n" "$a" >> "$FAKE_GH_LOG"',
      '  if [ "$prev" = "--body-file" ]; then cat "$a" > "$FAKE_GH_LOG.body"; fi',
      '  prev="$a"',
      'done',
      'exit "${FAKE_GH_EXIT:-0}"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return { env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_GH_LOG: log }, log };
}

const J = (...a) => a.join('');
const GHP = J('ghp_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8');

/** a task with something in every part of the description */
function fullTask() {
  const store = Store.open();
  const task = createTask(store, { title: 'Rate limit the API', specShort: 'Bucket per token, 100 a minute.', criteria: ['429 after 100 requests', 'headers say what is left'] });
  setStatus(Store.open(), reload(Store.open(), task), 'working');
  addStep(Store.open(), reload(Store.open(), task), { summary: 'Token bucket in middleware; asked @bob about the parser.', files: ['src/limit.ts', 'src/app.ts'], detail: '### Decisions\n\n- one bucket per token, not per IP' });
  addStep(Store.open(), reload(Store.open(), task), { summary: 'AUTO-TURN-SUMMARY', files: ['src/limit.ts'], detail: '## What the agent said it did\n\nstuff', source: 'claude session s1 · turn t1' });
  addStep(Store.open(), reload(Store.open(), task), { summary: 'Thought it over privately.', detail: 'PRIVATE-BODY-TEXT', private: true });
  updateSpec(Store.open(), reload(Store.open(), task), { full: '# Rate limit\n\nfull spec', reason: 'review asked for numbers' });
  setCriterion(Store.open(), reload(Store.open(), task), 1, true);
  setStatus(Store.open(), reload(Store.open(), task), 'validating', 'run npm test, then curl -i /api 101 times');
  return reload(Store.open(), task);
}

test('pr prints the task as a PR description: spec, ticked criteria, written steps and spec changes, files, how to verify, where it lives', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = fullTask();
  const r = run(sb.dir, ['pr', task.meta.id]);
  assert.equal(r.code, 0, r.err);
  const [title, blank, ...rest] = r.out.split('\n');
  assert.equal(title, 'Rate limit the API');
  assert.equal(blank, '');
  const body = rest.join('\n');
  assert.match(body, /^Bucket per token, 100 a minute\.$/m);
  assert.match(body, /^- \[x\] 429 after 100 requests$/m);
  assert.match(body, /^- \[ \] headers say what is left$/m);
  assert.match(body, /^- Token bucket in middleware; asked `@bob` about the parser\. — `@tester`, \d{4}-\d\d-\d\d$/m, 'a mention would notify on GitHub');
  assert.match(body, /^- \*\*Spec v2\*\*: review asked for numbers — `@tester`/m);
  assert.doesNotMatch(body, /AUTO-TURN-SUMMARY/, 'auto-logged turns are counted, not listed');
  assert.match(body, /_1 auto-logged or imported turn not listed — `dolly context \w+` has them\._/);
  assert.doesNotMatch(body, /PRIVATE-BODY-TEXT|\.local\/private/, 'a private note never leaves the machine');
  assert.match(body, /^## Files touched \(2\)\n\n- `src\/app\.ts`\n- `src\/limit\.ts`$/m);
  assert.match(body, /^## How to verify\n\nrun npm test, then curl -i \/api 101 times$/m);
  assert.match(body, /<details><summary>Latest step notes \(0001-tester~\w+\)<\/summary>\n\n### Decisions\n\n- one bucket per token, not per IP/);
  assert.doesNotMatch(body, /status working → validating|criteria: #1 checked/, 'status moves and ticks are not outcomes');
  assert.match(body, new RegExp(`<sub>dolly task \`${task.meta.id}\` \\(\`validating\`, spec v2, 3 steps\\) — \`\\.dolly/tasks/${task.meta.id}-rate-limit-the-api/\`: \`task\\.md\` · \`context/spec\\.md\` · \`context/steps\\.md\`</sub>`));
  assert.doesNotMatch(r.out, /@tester(?!`)/, 'no bare handle anywhere');
});

test('pr on a fresh task, a task still planning, or one with only auto-logged turns says what is missing', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const fresh = createTask(Store.open(), { title: 'Bare' });
  const bare = run(sb.dir, ['pr', fresh.meta.id]);
  assert.equal(bare.code, 0, bare.err);
  assert.match(bare.out, /_No short spec recorded\._/);
  assert.match(bare.out, /## Success criteria\n\n_None recorded\._/);
  assert.match(bare.out, /## What was done\n\n_No steps logged yet\._/);
  assert.doesNotMatch(bare.out, /Files touched|How to verify|<details>/);

  const planned = startPlan(Store.open(), 'Replay filters', 'filter by country');
  const plan = run(sb.dir, ['pr', planned.meta.id]);
  assert.equal(plan.code, 0, plan.err);
  assert.match(plan.out, /^> \*\*Still in planning\*\* — no spec is finalized yet/m);
  assert.match(plan.out, /`context\/plan\.md`/);

  const onlyAuto = createTask(Store.open(), { title: 'Only auto' });
  addStep(Store.open(), reload(Store.open(), onlyAuto), { summary: 'lifted', detail: 'x', source: 'pi session s · turn 1' });
  const auto = run(sb.dir, ['pr', onlyAuto.meta.id]);
  assert.match(auto.out, /_No step was written by hand\._\n\n_1 auto-logged or imported turn not listed/);
});

test('pr --json carries the body and what it was built from', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = fullTask();
  const r = run(sb.dir, ['pr', task.meta.id, '--json']);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.id, task.meta.id);
  assert.equal(j.title, 'Rate limit the API');
  assert.deepEqual(j.criteria, [{ text: '429 after 100 requests', checked: true }, { text: 'headers say what is left', checked: false }]);
  assert.deepEqual(j.entries.map((e) => e.kind), ['step', 'step', 'spec']);
  assert.equal(j.autoLogged, 1);
  assert.deepEqual(j.files, ['src/app.ts', 'src/limit.ts']);
  assert.equal(j.validation, 'run npm test, then curl -i /api 101 times');
  assert.equal(j.links.task, `.dolly/tasks/${task.meta.id}-rate-limit-the-api/task.md`);
  assert.match(j.body, /## What was done/);
});

test('the body is scrubbed on the way out even when the store holds a secret, and terminal escapes are stripped', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  // redaction turned off for this person's own text: the store holds it raw
  const store = Store.open();
  store.init();
  store.saveLocal({ redact: false });
  const task = createTask(Store.open(), { title: 'Leaky \u001b[31mred\u001b[0m' });
  addStep(Store.open(), reload(Store.open(), task), { summary: `pushed with ${GHP} from /Users/someone/x` });
  assert.match(fs.readFileSync(path.join(task.dir, 'task.md'), 'utf8'), new RegExp(GHP), 'raw in the store');
  const r = run(sb.dir, ['pr', task.meta.id]);
  assert.equal(r.code, 0, r.err);
  assert.ok(!r.out.includes(GHP), r.out);
  assert.match(r.out, /\[redacted:github-token\]/);
  assert.doesNotMatch(r.out, /\u001b/);
});

test('pr never runs gh without --create; --create refuses a guessed ref, and off a terminal wants --yes', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const gh = fakeGh(sb.dir);
  const task = fullTask();
  assert.equal(run(sb.dir, ['pr', task.meta.id], gh.env).code, 0);
  assert.equal(fs.existsSync(gh.log), false, 'printing is a read');

  const noYes = run(sb.dir, ['pr', task.meta.id, '--create'], { ...gh.env, DOLLY_AGENT: '1' });
  assert.equal(noYes.code, 1);
  assert.match(noYes.err, /--create opens a pull request on GitHub, and running inside an agent \(DOLLY_AGENT is set\).*--yes/);
  assert.equal(fs.existsSync(gh.log), false);

  // `limt` is a guess a read takes (and says so); a PR opened on a guess is a write
  const read = run(sb.dir, ['pr', 'limt'], gh.env);
  assert.equal(read.code, 0, read.err);
  assert.match(read.err, /closest match — name it by id/);
  const guessed = run(sb.dir, ['pr', 'limt', '--create', '--yes'], gh.env);
  assert.equal(guessed.code, 1);
  assert.match(guessed.err, /does not name a task/);
  assert.equal(fs.existsSync(gh.log), false);

  for (const bad of [['--yes'], ['--draft'], ['--base', 'main']]) {
    const r = run(sb.dir, ['pr', task.meta.id, ...bad], gh.env);
    assert.equal(r.code, 1, bad.join(' '));
    assert.match(r.err, /go with --create/);
  }
  assert.match(run(sb.dir, ['pr', task.meta.id, '--create', '--json', '--yes'], gh.env).err, /pick one/);
});

test('pr --create --yes hands gh the title and a body file, as argv — and passes on gh’s exit code', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const gh = fakeGh(sb.dir);
  const task = fullTask();
  const body = JSON.parse(run(sb.dir, ['pr', task.meta.id, '--json']).out).body;
  const r = run(sb.dir, ['pr', task.meta.id, '--create', '--yes', '--draft', '--base', 'main'], { ...gh.env, DOLLY_AGENT: '1' });
  assert.equal(r.code, 0, r.err);
  const argv = fs.readFileSync(gh.log, 'utf8').trimEnd().split('\n');
  assert.deepEqual(argv.slice(0, 4), ['pr', 'create', '--title', 'Rate limit the API']);
  assert.equal(argv[4], '--body-file');
  assert.deepEqual(argv.slice(6), ['--draft', '--base', 'main']);
  assert.equal(fs.readFileSync(`${gh.log}.body`, 'utf8'), `${body}\n`);
  assert.equal(fs.existsSync(argv[5]), false, 'the body file is removed after');

  const failing = run(sb.dir, ['pr', task.meta.id, '--create', '--yes'], { ...gh.env, FAKE_GH_EXIT: '3' });
  assert.equal(failing.code, 3);

  const empty = path.join(sb.dir, 'empty-bin');
  fs.mkdirSync(empty);
  const missing = run(sb.dir, ['pr', task.meta.id, '--create', '--yes'], { PATH: empty });
  assert.equal(missing.code, 1);
  assert.match(missing.err, /gh \(the GitHub CLI\) is not on PATH/);
});
