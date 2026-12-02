// run alone (`node --test tests/merge.test.mjs`) this file must still never touch the real home
import "./isolate.mjs";
// Two people, two clones, offline, one task — then a real `git merge`. Every
// step body must come through intact, attributed and in order (store v10:
// steps.jsonl, one line per step, merged as a union), and every concurrent
// task.md change must survive the fold (events v2).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parseStepsFile, readStepView } from '../dist/core/steplog.js';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

function world(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-clones-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, DOLLY_NO_UPDATE_CHECK: '1', NO_COLOR: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e.c', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e.c' };
  for (const k of ['DOLLY_DIR', 'DOLLY_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID']) delete env[k];
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, env, encoding: 'utf8' });
  const dolly = (cwd, user, args, input) =>
    execFileSync(process.execPath, [CLI, ...args], { cwd, env: { ...env, DOLLY_USER: user }, encoding: 'utf8', input });
  const tryDolly = (cwd, user, args) => spawnSync(process.execPath, [CLI, ...args], { cwd, env: { ...env, DOLLY_USER: user }, encoding: 'utf8' });
  const merge = (cwd, from) => spawnSync('git', ['merge', '-q', from, '-m', `merge ${from}`], { cwd, env, encoding: 'utf8' });
  return { root, env, git, dolly, tryDolly, merge };
}

/** every body in a task's renderings, as `kind id` → text, read the way a person would */
function renderedBodies(taskDir) {
  const out = new Map();
  for (const f of ['steps.md', 'steps.compacted.md']) {
    const file = path.join(taskDir, 'context', f);
    if (!fs.existsSync(file)) continue;
    const p = parseStepsFile(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(p.problems, [], `${f} reads block by block`);
    for (const b of p.blocks) {
      assert.ok(!out.has(`${b.kind} ${b.id}`), `${b.kind} ${b.id} rendered once`);
      out.set(`${b.kind} ${b.id}`, { text: b.text, file: f });
    }
  }
  return out;
}

/** files under `dir` holding a line git writes when it could not merge */
function conflictMarkers(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const file = path.join(e.parentPath ?? e.path, e.name);
    if (/^(<{7}|>{7}) /m.test(fs.readFileSync(file, 'utf8'))) out.push(file);
  }
  return out;
}

const detail = (who, i) => [`${who} step ${i}: the decision`, '', '- files: none', '- task status: todo', '', `${who} step ${i}: the gotcha`, '```sh', '## not a heading', '```'].join('\n');

test('two clones log steps with detail and a rollup offline; git merges with no conflict and every body is intact, attributed and in order', (t) => {
  const { root, git, dolly, merge } = world(t);
  const origin = path.join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  const a = path.join(root, 'alice');
  git(root, 'clone', '-q', origin, a);
  fs.writeFileSync(path.join(a, 'README'), 'x\n');
  const id = JSON.parse(dolly(a, 'alice', ['new', 'Shared task', '--json'])).id;
  dolly(a, 'alice', ['step', id, '-m', 'base', '--detail', detail('base', 1)]);
  git(a, 'add', '-A');
  git(a, 'commit', '-qm', 'base');
  git(a, 'push', '-q', 'origin', 'main');
  const b = path.join(root, 'bob');
  git(root, 'clone', '-q', origin, b);

  // alice: four steps, then a rollup of the oldest — all offline
  for (let i = 2; i <= 5; i++) dolly(a, 'alice', ['step', id, '-m', `alice ${i}`, '--detail', detail('alice', i)]);
  const through = /--through (\S+)/.exec(dolly(a, 'alice', ['compact', id]))[1];
  dolly(a, 'alice', ['compact', id, '--through', through, '--save', '--file', '-'], '### State\n\nALICE-ROLLUP: steps one and two settled the format.\n');
  git(a, 'add', '-A');
  git(a, 'commit', '-qm', 'alice');
  git(a, 'push', '-q', 'origin', 'main');

  // bob: two steps of his own, numbered 2 and 3 like alice's
  for (let i = 2; i <= 3; i++) dolly(b, 'bob', ['step', id, '-m', `bob ${i}`, '--detail', detail('bob', i)]);
  git(b, 'add', '-A');
  git(b, 'commit', '-qm', 'bob');
  git(b, 'fetch', '-q', 'origin');
  const m = merge(b, 'origin/main');
  assert.equal(m.status, 0, `merge stopped: ${m.stdout}${m.stderr}`);
  assert.deepEqual(conflictMarkers(path.join(b, '.dolly')), [], 'no conflict markers anywhere in the store');

  // the first command after the merge brings the renderings in line
  const board = dolly(b, 'bob', ['board']);
  assert.match(board, /Shared task/);
  const taskDir = path.join(b, '.dolly', 'tasks', fs.readdirSync(path.join(b, '.dolly', 'tasks'))[0]);
  const bodies = renderedBodies(taskDir);
  const steps = [...bodies].filter(([k]) => k.startsWith('step '));
  assert.equal(steps.length, 7, 'base + alice 2–5 + bob 2–3, nothing lost, nothing doubled');
  for (const [who, i] of [['base', 1], ['alice', 2], ['alice', 3], ['alice', 4], ['alice', 5], ['bob', 2], ['bob', 3]]) {
    const hits = steps.filter(([, v]) => v.text.includes(`${who} step ${i}: the decision`));
    assert.equal(hits.length, 1, `${who} ${i} is in exactly one block`);
    const [key, { text }] = hits[0];
    const author = who === 'base' ? 'alice' : who;
    assert.match(key, new RegExp(`^step 000${i}-${author}~[0-9a-z]{4}$`), `${who} ${i} is filed under its author`);
    assert.match(text, new RegExp(`^## 000${i} · \\S+ · @${author}\\n`), 'one header, its own');
    assert.ok(text.endsWith(detail(who, i)), `${who} ${i}'s body is whole, byte for byte`);
    for (const other of ['alice', 'bob']) if (other !== who && who !== 'base') assert.doesNotMatch(text, new RegExp(`${other} step`), 'no one else\'s lines inside');
  }
  // alice's rollup moved her two oldest bodies; bob's step 2 stayed live
  assert.equal(bodies.get([...bodies.keys()].find((k) => k.startsWith('rollup '))).file, 'steps.md');
  const where = (who, i) => steps.find(([, v]) => v.text.includes(`${who} step ${i}:`))[1].file;
  assert.equal(where('base', 1), 'steps.compacted.md');
  assert.equal(where('alice', 2), 'steps.compacted.md');
  assert.equal(where('bob', 2), 'steps.md');
  // in order: by step number, both 3s after both 2s
  const live = parseStepsFile(fs.readFileSync(path.join(taskDir, 'context', 'steps.md'), 'utf8')).blocks.map((x) => parseInt(x.id, 10));
  assert.deepEqual(live, [...live].sort((x, y) => x - y));

  const ctx = dolly(b, 'bob', ['context', id, '--full']);
  for (const [who, i] of [['alice', 3], ['alice', 4], ['alice', 5], ['bob', 2], ['bob', 3]]) {
    assert.equal(ctx.split(`${who} step ${i}: the gotcha`).length - 1, 1, `${who} ${i} shown once in context`);
  }
  assert.match(ctx, /ALICE-ROLLUP/);
  // the next step takes a number nobody used
  assert.match(dolly(b, 'bob', ['step', id, '-m', 'after', '--detail', 'after the merge']), /^step 0009 logged/);
  assert.deepEqual(readStepView(taskDir).all.map((x) => x.n).filter((n) => n >= 6), [6, 9]);
});

test('one person, the same step number on two branches: two steps after the merge, a bare number asks which', (t) => {
  const { root, git, dolly, tryDolly, merge } = world(t);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README'), 'x\n');
  const id = JSON.parse(dolly(repo, 'alice', ['new', 'Two branches', '--json'])).id;
  dolly(repo, 'alice', ['step', id, '-m', 'one', '--detail', 'ONE']);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'one');
  git(repo, 'checkout', '-qb', 'side');
  dolly(repo, 'alice', ['step', id, '-m', 'side two', '--detail', 'SIDE TWO\n\n- files: none']);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'side');
  git(repo, 'checkout', '-q', 'main');
  dolly(repo, 'alice', ['step', id, '-m', 'main two', '--detail', 'MAIN TWO\n\n- files: none']);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'main');
  const m = merge(repo, 'side');
  assert.equal(m.status, 0, `merge stopped: ${m.stdout}${m.stderr}`);

  dolly(repo, 'alice', ['board']);
  const taskDir = path.join(repo, '.dolly', 'tasks', fs.readdirSync(path.join(repo, '.dolly', 'tasks'))[0]);
  const twos = [...renderedBodies(taskDir)].filter(([k]) => /^step 0002-alice~/.test(k));
  assert.equal(twos.length, 2, 'two blocks, not one with two headers');
  assert.deepEqual(twos.map(([, v]) => v.text.split('\n').pop()).sort(), ['- files: none', '- files: none']);
  assert.deepEqual(twos.map(([, v]) => /(MAIN|SIDE) TWO/.exec(v.text)[0]).sort(), ['MAIN TWO', 'SIDE TWO']);
  assert.notEqual(twos[0][0], twos[1][0], 'distinct ids');
  // each summary line points at its own body
  const md = fs.readFileSync(path.join(taskDir, 'task.md'), 'utf8');
  for (const [k] of twos) assert.equal(md.split(`steps.md#${k.slice(5)}`).length - 1, 1);
  // "step 2" by alice is now two things: dolly asks instead of picking one
  const r = tryDolly(repo, 'alice', ['compact', id, '--through', '2', '--keep', '0', '--save', '--file', '-']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /step 0002 is ambiguous — 0002-alice~\w{4}, 0002-alice~\w{4}; pass the full id/);
});

test('concurrent task.md changes commute: first log lines, criteria ticks and spec bumps from two branches all survive', (t) => {
  const { root, git, dolly, tryDolly, merge } = world(t);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README'), 'x\n');
  const id = JSON.parse(dolly(repo, 'alice', ['new', 'Commute', '--criteria', 'first', '--criteria', 'second', '--json'])).id;
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'new');
  git(repo, 'checkout', '-qb', 'bob');
  // both sides' FIRST log line: each used to replace the placeholder section
  dolly(repo, 'bob', ['step', id, '-m', 'BOB-FIRST']);
  dolly(repo, 'bob', ['spec', id, '--full', 'BOB SPEC', '--reason', 'bob']);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'bob');
  git(repo, 'checkout', '-q', 'main');
  dolly(repo, 'alice', ['step', id, '-m', 'ALICE-FIRST']);
  dolly(repo, 'alice', ['spec', id, '--full', 'ALICE SPEC', '--reason', 'alice']);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'alice');
  // both rewrote the full spec: git stops on spec.md, and should
  const m = merge(repo, 'bob');
  assert.notEqual(m.status, 0);
  assert.match(git(repo, 'status', '--short'), /^UU .*context\/spec\.md$/m);
  assert.doesNotMatch(git(repo, 'status', '--short'), /^UU .*(log\.jsonl|task\.md|steps)/m, 'only spec.md conflicts');

  const ctx = dolly(repo, 'alice', ['context', id, '--brief']);
  assert.match(ctx, /ALICE-FIRST/);
  assert.match(ctx, /BOB-FIRST/, 'both first lines survived');
  assert.match(ctx, /spec v2 /, 'two bumps to v2 are v2, not v3');
  // a spec.md holding conflict markers is never filed away as history
  const bump = tryDolly(repo, 'alice', ['spec', id, '--full', 'v3?']);
  assert.notEqual(bump.status, 0);
  assert.match(bump.stderr, /spec\.md still holds a merge conflict \(line \d+: "<<<<<<< HEAD"\)/);
  // resolved by a person, the next bump is v3
  const specFile = execFileSync('git', ['diff', '--name-only', '--diff-filter=U'], { cwd: repo, encoding: 'utf8' }).trim();
  const raw = fs.readFileSync(path.join(repo, specFile), 'utf8');
  fs.writeFileSync(path.join(repo, specFile), raw.replace(/^<<<<<<< .*\n([\s\S]*?)^=======\n[\s\S]*?^>>>>>>> .*\n/gm, '$1'));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'merge');
  dolly(repo, 'alice', ['spec', id, '--full', 'MERGED SPEC', '--reason', 'merged both']);
  assert.match(dolly(repo, 'alice', ['context', id, '--brief']), /spec v3 /);

  // criteria: alice ticks #1, bob ticks #2, offline — both stay ticked
  git(repo, 'checkout', '-qb', 'bob2');
  const tick = (user, n) => {
    const f = path.join(repo, `tick-${user}.mjs`);
    fs.writeFileSync(f, `const { Store } = await import(${JSON.stringify(path.join(path.dirname(CLI), 'core', 'store.js'))});
const T = await import(${JSON.stringify(path.join(path.dirname(CLI), 'core', 'task.js'))});
const s = Store.open(); T.setCriterion(s, s.resolve(${JSON.stringify(id)}), ${n}, true);`);
    execFileSync(process.execPath, [f], { cwd: repo, env: { ...process.env, DOLLY_DIR: '', DOLLY_USER: user } });
    fs.rmSync(f);
  };
  tick('bob', 2);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'bob ticks');
  git(repo, 'checkout', '-q', 'main');
  tick('alice', 1);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'alice ticks');
  assert.equal(merge(repo, 'bob2').status, 0);
  const crit = dolly(repo, 'alice', ['context', id, '--brief']);
  assert.match(crit, /- \[x\] first/);
  assert.match(crit, /- \[x\] second/);
});

test('criteria appended on two clones both survive a real git merge, in the same order whichever way it went', (t) => {
  const { root, git, dolly, merge } = world(t);
  const a = path.join(root, 'alice');
  fs.mkdirSync(a);
  git(a, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(a, 'README'), 'x\n');
  const id = JSON.parse(dolly(a, 'alice', ['new', 'Export csv', '--criteria', 'csv has a header row', '--json'])).id;
  git(a, 'add', '-A');
  git(a, 'commit', '-qm', 'base');
  const b = path.join(root, 'bob');
  git(root, 'clone', '-q', a, b);

  dolly(a, 'alice', ['spec', id, '--add-criteria', 'alice criterion']);
  git(a, 'add', '-A');
  git(a, 'commit', '-qm', 'alice');
  dolly(b, 'bob', ['spec', id, '--add-criteria', 'bob criterion']);
  git(b, 'add', '-A');
  git(b, 'commit', '-qm', 'bob');
  // each side merges the other's commit: the union leaves the two halves of
  // the log in opposite orders
  git(a, 'fetch', '-q', b, 'main:bob');
  git(b, 'fetch', '-q', a, 'main:alice');
  assert.equal(merge(a, 'bob').status, 0);
  assert.equal(merge(b, 'alice').status, 0);
  const logs = [a, b].map((dir) => fs.readFileSync(path.join(dir, '.dolly', 'tasks', fs.readdirSync(path.join(dir, '.dolly', 'tasks'))[0], 'log.jsonl'), 'utf8'));
  assert.notEqual(logs[0], logs[1], 'the two merges did write the lines in different orders');

  const crit = (dir) => /## Success Criteria\n\n([\s\S]*?)\n\n## /.exec(dolly(dir, 'bob', ['context', id, '--brief']))[1];
  const one = crit(a);
  assert.match(one, /- \[ \] csv has a header row/);
  assert.match(one, /- \[ \] alice criterion/);
  assert.match(one, /- \[ \] bob criterion/);
  assert.equal(crit(b), one, 'the other merge direction folds the same list');
  // and the renderings git merged as a union are rendered again, not held back
  const taskMd = (dir) => fs.readFileSync(path.join(dir, '.dolly', 'tasks', fs.readdirSync(path.join(dir, '.dolly', 'tasks'))[0], 'task.md'), 'utf8');
  dolly(a, 'alice', ['board']);
  dolly(b, 'bob', ['board']);
  assert.equal(taskMd(a), taskMd(b));
});
