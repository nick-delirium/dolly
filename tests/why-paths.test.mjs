// run alone (`node --test tests/why-paths.test.mjs`) this file must still never touch the real home
import "./isolate.mjs";
// A file is one file however it is typed: from a subdirectory, in another
// case, through `..` or a symlink, and after a git rename. `why` and
// `step --files` record and find it under the one spelling steps use.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { pastNames } from '../dist/core/git.js';
import { why } from '../dist/core/recall.js';
import { Store } from '../dist/core/store.js';
import { addStep, createTask, normalizeFiles, reload, typedFile } from '../dist/core/task.js';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

/** a git repo with a `.dolly/` of its own, found from any directory inside it */
function repo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-paths-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  fs.mkdirSync(path.join(dir, 'src', 'core'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'core', 'lock.ts'), 'export {};\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  const store = new Store({ root: path.join(dir, '.dolly'), project: dir, kind: 'repo' });
  store.init();
  const task = createTask(store, { title: 'Lock writes' });
  addStep(store, reload(store, task), { summary: 'Added the write lock.', files: ['src/core/lock.ts'] });
  const run = (cwd, args) =>
    spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, DOLLY_DIR: '', DOLLY_USER: 'tester', NO_COLOR: '1' } });
  return { dir, git, store, task, run };
}

test('why finds a file typed from a subdirectory, in another case, through .. or a symlink', (t) => {
  const { dir, store, task, run } = repo(t);
  const out = run(path.join(dir, 'src'), ['why', 'core/lock.ts']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^why src\/core\/lock\.ts$/m);
  assert.match(out.stdout, /Changed by 1 task/);

  for (const typed of ['SRC/core/lock.ts', 'src/../src/core/lock.ts', './src/core/lock.ts']) {
    const w = why(store, typed, dir);
    assert.equal(w.file, 'src/core/lock.ts', typed);
    assert.deepEqual(w.touched.map((x) => x.task.meta.id), [task.meta.id], typed);
  }
  const link = path.join(os.tmpdir(), `dolly-link-${process.pid}-${Date.now()}`);
  fs.symlinkSync(dir, link);
  // unlink, not rmSync: by now `dir` is gone, and rmSync({force}) follows the
  // dangling link, finds nothing and leaves the link itself behind
  t.after(() => { try { fs.unlinkSync(link); } catch { /* already gone */ } });
  assert.equal(why(store, path.join(link, 'src', 'core', 'lock.ts'), dir).file, 'src/core/lock.ts', 'an absolute path through a symlinked checkout');
  // a cwd outside the project never reinterprets a project path
  assert.equal(typedFile(dir, os.tmpdir(), 'src/core/lock.ts'), 'src/core/lock.ts');
  assert.deepEqual(normalizeFiles(dir, ['src/../src/a.ts', './b.ts', 'c/']), ['src/a.ts', 'b.ts', 'c']);
});

test('step --files typed in a subdirectory records the project path', (t) => {
  const { dir, store, task, run } = repo(t);
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), '');
  const r = run(path.join(dir, 'src'), ['step', task.meta.id, '-m', 'touched a and the lock', '--files', 'a.ts,core/lock.ts,gone.ts,src/core/lock.ts']);
  assert.equal(r.status, 0, r.stderr);
  const w = why(store, 'src/a.ts', dir);
  assert.equal(w.touched.length, 1, 'recorded as src/a.ts, not a.ts');
  // a file that is not on disk (deleted in the step) is where it was typed
  assert.equal(why(store, 'src/gone.ts', dir).touched.length, 1);
  assert.equal(why(store, 'a.ts', path.join(dir, 'src')).file, 'src/a.ts');
  // deleted since: typed from where it lived, the recorded spelling is found
  fs.rmSync(path.join(dir, 'src', 'a.ts'));
  assert.equal(why(store, 'src/a.ts', path.join(dir, 'src')).file, 'src/a.ts', 'src/src/a.ts does not exist and was never recorded; src/a.ts was');
});

test('after git mv, why on the new name shows the history recorded under the old one', (t) => {
  const { dir, git, store, task } = repo(t);
  git('mv', 'src/core/lock.ts', 'src/core/mutex.ts');
  git('commit', '-q', '-m', 'rename lock to mutex');
  assert.ok(pastNames(dir, 'src/core/mutex.ts').includes('src/core/lock.ts'));
  const w = why(store, 'src/core/mutex.ts', dir);
  assert.deepEqual(w.renamedFrom, ['src/core/lock.ts']);
  assert.deepEqual(w.touched.map((x) => x.task.meta.id), [task.meta.id]);
  assert.ok(w.commits.some((c) => c.subject === 'init'), 'commits follow the rename too');
  // outside a repo there is nothing to follow, and nothing fails
  const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-norepo-')));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  assert.deepEqual(pastNames(plain, 'a.ts'), []);
});
