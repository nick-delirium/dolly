// run alone (`node --test tests/git.test.mjs`) this file must still never touch the real home
import "./isolate.mjs";
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { commitsNaming, commonDir, treeState } from '../dist/core/git.js';

function tmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function initRepo(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@e.c'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'f'), 'x\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
}

test('commonDir returns an absolute path inside a repo', (t) => {
  const repo = tmp('dolly-git-');
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initRepo(repo);

  const cd = commonDir(repo);
  assert.ok(cd, 'resolves in a repo');
  assert.ok(path.isAbsolute(cd), `absolute, got ${cd}`);
  assert.equal(fs.existsSync(cd), true, 'points at a real .git dir');
});

test('commonDir is identical across a linked worktree', (t) => {
  const repo = tmp('dolly-git-');
  const wt = path.join(tmp('dolly-wt-'), 'linked');
  t.after(() => {
    execFileSync('git', ['worktree', 'remove', '--force', wt], { cwd: repo });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(wt), { recursive: true, force: true });
  });
  initRepo(repo);
  execFileSync('git', ['worktree', 'add', '-q', wt, 'HEAD'], { cwd: repo });

  const fromMain = commonDir(repo);
  const fromWorktree = commonDir(wt);
  assert.ok(fromMain && fromWorktree);
  // show-toplevel differs per worktree; the common dir must not.
  assert.notEqual(
    execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: repo, encoding: 'utf8' }).trim(),
    execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: wt, encoding: 'utf8' }).trim(),
  );
  assert.equal(fromWorktree, fromMain, 'both worktrees share one common dir');
});

test('commonDir resolves symlinks, matching realpathSync', (t) => {
  const real = tmp('dolly-git-');
  const link = path.join(tmp('dolly-lnk-'), 'link');
  t.after(() => {
    fs.rmSync(real, { recursive: true, force: true });
    fs.rmSync(path.dirname(link), { recursive: true, force: true });
  });
  initRepo(real);
  fs.symlinkSync(real, link);
  // reached through a symlink, the common dir must still be the canonical one,
  // so it matches the realpath'd keys repoIdentity/projectKey compute.
  assert.equal(commonDir(link), path.join(fs.realpathSync(link), '.git'));
});

test('commonDir is null outside a git repo', (t) => {
  const plain = tmp('dolly-plain-');
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  assert.equal(commonDir(plain), null);
});

test('commitsNaming finds commits that name a task, and says which landed on main', (t) => {
  const repo = tmp('dolly-git-');
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initRepo(repo);
  execFileSync('git', ['branch', '-M', 'main'], { cwd: repo });
  const commit = (msg) => {
    fs.appendFileSync(path.join(repo, 'f'), `${msg}\n`);
    execFileSync('git', ['commit', '-qam', msg], { cwd: repo });
  };
  commit('fix: token expiry\n\nDolly-Task: ab12cd34');
  execFileSync('git', ['checkout', '-qb', 'feature'], { cwd: repo });
  commit('wip on ab12cd34 follow-up');
  commit('unrelated');

  const hits = commitsNaming(repo, 'ab12cd34');
  assert.deepEqual(hits.map((c) => c.subject), ['wip on ab12cd34 follow-up', 'fix: token expiry']);
  assert.deepEqual(hits.map((c) => c.landed), [false, true]);
  assert.deepEqual(commitsNaming(repo, 'zz99zz99'), []);
  assert.deepEqual(commitsNaming(os.tmpdir(), 'ab12cd34'), [], 'outside a repo: nothing, no throw');
});

/** what treeState kept before it split its git call: one `status -uall`, the skipped dir dropped after */
function oneCallTree(top, skip) {
  const raw = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: top, encoding: 'utf8' });
  const files = {};
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const xy = e.slice(0, 2);
    const rel = e.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') i++;
    if (rel === skip || rel.startsWith(`${skip}/`)) continue;
    let sig = xy;
    try {
      const st = fs.statSync(path.join(top, rel));
      sig += `:${st.size}:${st.mtimeMs}`;
    } catch {
      sig += ':gone';
    }
    files[rel] = sig;
  }
  let head = null;
  try {
    head = execFileSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: top, encoding: 'utf8' }).trim() || null;
  } catch {
    /* no commit yet */
  }
  return { top, head, files };
}

test('the working-tree snapshot keeps every change the single status call saw, and git never walks the store', (t) => {
  const repo = tmp('dolly-tree-');
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const w = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  };
  const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  git('config', 'user.email', 't@e.c');
  git('config', 'user.name', 't');
  assert.deepEqual(treeState(repo, [path.join(repo, '.dolly')]), { top: repo, head: null, files: {} }, 'no commit yet: no HEAD');
  for (const f of ['keep', 'edit', 'staged', 'both', 'gone', 'gone-staged', 'old name', 'src/deep/x.ts', '.gitignore']) w(f, `${f}\n`);
  w('.gitignore', 'ignored.log\n');
  // the store, committed: 40 tasks of a few files each
  for (let i = 0; i < 40; i++) for (const f of ['log.jsonl', 'task.md', 'context/steps.jsonl']) w(`.dolly/tasks/t${i}/${f}`, `${i}\n`);
  git('add', '-A');
  git('commit', '-qm', 'base');
  w('edit', 'edited\n');
  w('staged', 'staged\n');
  git('add', 'staged');
  w('both', 'one\n');
  git('add', 'both');
  w('both', 'two\n');
  fs.rmSync(path.join(repo, 'gone'));
  git('rm', '-q', 'gone-staged');
  git('mv', 'old name', 'new näme');
  w('src/deep/x.ts', 'changed\n');
  w('untracked file', 'u\n');
  w('newdir/a/b.txt', 'b\n');
  w('ignored.log', 'i\n');
  w('added', 'a\n');
  git('add', 'added');
  execFileSync('git', ['init', '-q', path.join(repo, 'nested')]);
  w('nested/inner', 'n\n');
  // and changes inside the store, which the snapshot leaves out
  w('.dolly/tasks/t1/task.md', 'changed\n');
  w('.dolly/tasks/t2/new.md', 'new\n');
  w('.dolly/stray', 's\n');

  const store = path.join(repo, '.dolly');
  const trace = path.join(repo, '..', `${path.basename(repo)}.trace`);
  t.after(() => fs.rmSync(trace, { force: true }));
  process.env.GIT_TRACE2_PERF = trace;
  let now;
  try {
    now = treeState(repo, [store]);
  } finally {
    delete process.env.GIT_TRACE2_PERF;
  }
  const want = oneCallTree(repo, '.dolly');
  assert.deepEqual(now, want);
  assert.ok(Object.keys(want.files).length >= 10, JSON.stringify(want.files));
  assert.ok(want.head && want.files['nested/'] && want.files['new näme'] && want.files['newdir/a/b.txt'], JSON.stringify(want.files));
  // git read no directory of the store: 40 tasks are 80+ directories
  const visited = [...fs.readFileSync(trace, 'utf8').matchAll(/directories-visited:(\d+)/g)].reduce((n, m) => n + Number(m[1]), 0);
  assert.ok(visited < 10, `git visited ${visited} directories`);
  // a store outside the repo, or none: the same snapshot, the store's changes in it
  assert.deepEqual(treeState(repo, []), oneCallTree(repo, '\0'));
});
