// run alone (`node --test tests/git-hooks.test.mjs`) this file must still never touch the real home
import "./isolate.mjs";
// `dolly install git-hooks`: a commit-msg hook that adds `Dolly-Task: <id>`
// for the current task. Opt-in, never fails or blocks a commit, never edits a
// hook another tool manages, and uninstall puts the hook file back byte for
// byte. Every git and dolly here runs in a temp repo with its own HOME.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { removeShellBlock, setShellBlock, shellState } from '../dist/core/tomledit.js';
import { gitHookBlock } from '../dist/install.js';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

/** PATH without any `dolly` on it: the hook must find only the shim, or nothing */
const PATH_NO_DOLLY = (process.env.PATH ?? '')
  .split(path.delimiter)
  .filter((d) => d && !fs.existsSync(path.join(d, 'dolly')))
  .join(path.delimiter);

function world(t, { shim = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-githooks-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  for (const d of [home, repo, bin]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(root, 'gitconfig'), '');
  // the `dolly` a hook finds: this build, never one installed on the machine
  fs.writeFileSync(path.join(bin, 'dolly'), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
  const env = {
    ...process.env,
    HOME: home,
    DOLLY_HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    CODEX_HOME: path.join(home, '.codex'),
    GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'T',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 'T',
    GIT_COMMITTER_EMAIL: 't@example.com',
    DOLLY_USER: 'tester',
    DOLLY_NO_UPDATE_CHECK: '1',
    NO_COLOR: '1',
    PATH: shim ? `${bin}${path.delimiter}${PATH_NO_DOLLY}` : PATH_NO_DOLLY,
  };
  for (const k of ['DOLLY_DIR', 'DOLLY_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'GIT_REFLOG_ACTION', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k];
  const git = (...args) => spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
  const dolly = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, env, encoding: 'utf8' });
    return { out: r.stdout ?? '', err: r.stderr ?? '', code: r.status };
  };
  git('init', '-q', '-b', 'main');
  const hook = path.join(repo, '.git', 'hooks', 'commit-msg');
  const commit = (msg, ...extra) => {
    fs.appendFileSync(path.join(repo, 'f.txt'), `${msg}\n`);
    git('add', 'f.txt');
    return git('commit', '-q', '-m', msg, ...extra);
  };
  const message = (rev = 'HEAD') => git('log', '-1', '--format=%B', rev).stdout.trim();
  /** a store with one task in `working`: the current task */
  const task = () => {
    dolly('init', '--yes', '--no-agents');
    const id = JSON.parse(dolly('new', 'Hooked work', '--json').out).id;
    dolly('status', id, 'working');
    return id;
  };
  return { root, home, repo, bin, env, git, dolly, hook, commit, message, task };
}

test('the marker block goes under the shebang and comes out leaving the script byte for byte', () => {
  const block = gitHookBlock();
  for (const src of ['', '#!/bin/sh\n', '#!/bin/bash\nset -e\nnpx commitlint --edit "$1"\n', 'echo no shebang\n', '#!/bin/sh']) {
    const put = setShellBlock(src, block);
    assert.ok('text' in put, JSON.stringify(src));
    if (src.startsWith('#!')) assert.ok(put.text.startsWith(`${src.split('\n')[0]}\n# dolly:start\n`), put.text);
    assert.equal(shellState(put.text).kind, 'block');
    assert.deepEqual(setShellBlock(put.text, block), put, 'idempotent');
    const back = removeShellBlock(put.text);
    assert.equal(back.text, src === '#!/bin/sh' ? '#!/bin/sh\n' : src, JSON.stringify(src));
  }
  for (const bad of ['# dolly:start\nx\n', 'x\n# dolly:end\n', '# dolly:start\n# dolly:end\n# dolly:start\n# dolly:end\n']) {
    assert.equal(shellState(bad).kind, 'refuse', bad);
    assert.ok('refuse' in setShellBlock(bad, block));
    assert.ok('refuse' in removeShellBlock(bad));
  }
});

test('a commit gets Dolly-Task: <current task> once: -m, the editor, and an amend that keeps the one it had', (t) => {
  const w = world(t);
  const id = w.task();
  const r = w.dolly('install', 'git-hooks');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /wrote .*\.git\/hooks\/commit-msg/);
  assert.equal(fs.statSync(w.hook).mode & 0o777, 0o755);
  assert.match(fs.readFileSync(w.hook, 'utf8'), /^#!\/bin\/sh\n# dolly:start\n/);

  assert.equal(w.commit('first').status, 0);
  assert.equal(w.message(), `first\n\nDolly-Task: ${id}`);
  assert.equal(w.git('commit', '-q', '--amend', '-m', `first again\n\nDolly-Task: abcd2345`).status, 0);
  assert.equal(w.message(), 'first again\n\nDolly-Task: abcd2345', 'a trailer already there is kept, not doubled');
  assert.equal(w.git('commit', '-q', '--amend', '--no-edit').status, 0);
  assert.equal(w.message().match(/Dolly-Task:/g).length, 1);

  // the editor flow, `commit -v` included: comments and the diff below the cut line go
  const editor = path.join(w.bin, 'editor');
  fs.writeFileSync(editor, '#!/bin/sh\n{ printf "typed in the editor\\n"; cat "$1"; } > "$1.t" && mv "$1.t" "$1"\n', { mode: 0o755 });
  fs.appendFileSync(path.join(w.repo, 'f.txt'), 'more\n');
  w.git('add', 'f.txt');
  const ed = spawnSync('git', ['commit', '-q', '-v'], { cwd: w.repo, env: { ...w.env, GIT_EDITOR: editor }, encoding: 'utf8' });
  assert.equal(ed.status, 0, ed.stderr);
  assert.equal(w.message(), `typed in the editor\n\nDolly-Task: ${id}`);

  // an empty message still aborts: a lone trailer would have let it through
  const noop = path.join(w.bin, 'noop');
  fs.writeFileSync(noop, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.appendFileSync(path.join(w.repo, 'f.txt'), 'abandoned\n');
  w.git('add', 'f.txt');
  const empty = spawnSync('git', ['commit', '-q'], { cwd: w.repo, env: { ...w.env, GIT_EDITOR: noop }, encoding: 'utf8' });
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /empty commit message/);
});

test('merges and cherry-picks carry their own; no store, no current task, or no dolly on PATH: the commit goes through untouched', (t) => {
  const w = world(t);
  const id = w.task();
  w.dolly('install', 'git-hooks');
  w.commit('base');
  w.git('checkout', '-q', '-b', 'side');
  fs.writeFileSync(path.join(w.repo, 's.txt'), 's\n');
  w.git('add', 's.txt');
  w.git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'side work, before the hook');
  w.git('checkout', '-q', 'main');
  w.commit('main work');
  assert.equal(w.git('merge', '-q', '--no-ff', 'side', '-m', 'Merge side').status, 0);
  assert.equal(w.message(), 'Merge side');
  w.git('checkout', '-q', 'side');
  fs.writeFileSync(path.join(w.repo, 'c.txt'), 'c\n');
  w.git('add', 'c.txt');
  w.git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'to pick');
  w.git('checkout', '-q', 'main');
  assert.equal(w.git('cherry-pick', 'side').status, 0);
  assert.equal(w.message(), 'to pick');

  // no current task
  w.dolly('status', id, 'todo');
  assert.equal(w.commit('no task').status, 0);
  assert.equal(w.message(), 'no task');
  // no dolly on PATH: the hook is a no-op
  w.dolly('status', id, 'working');
  const bare = spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'no dolly here'], { cwd: w.repo, env: { ...w.env, PATH: PATH_NO_DOLLY }, encoding: 'utf8' });
  assert.equal(bare.status, 0, bare.stderr);
  assert.equal(w.message(), 'no dolly here');
  // a store that cannot be read: still a silent no-op
  fs.writeFileSync(path.join(w.repo, '.dolly', 'config.json'), '{"version": 10,');
  assert.equal(w.commit('broken store').status, 0);
  assert.equal(w.message(), 'broken store');
});

test('a hook never fails and never prints to stdout, whatever it is handed — a missing message file, an unknown hook, a flag this dolly does not know', (t) => {
  const w = world(t);
  for (const args of [['commit-msg'], ['commit-msg', '/nonexistent/msg'], ['commit-msg', path.join(w.repo, 'nope')], ['bogus'], ['session-start', '--from-a-newer-plugin'], ['commit-msg', '--bogus', 'x']]) {
    const r = w.dolly('hook', ...args);
    assert.equal(r.code, 0, args.join(' '));
    assert.equal(r.out, '', args.join(' '));
  }
  assert.equal(w.dolly('statusline', '--bogus').code, 0);
});

test('an existing shell hook keeps its bytes, mode and exit status around dolly’s lines; uninstall restores it exactly', (t) => {
  const w = world(t);
  const id = w.task();
  const mine = '#!/bin/bash\n# my check\ngrep -q "JIRA-" "$1" || { echo "need a JIRA id" >&2; exit 1; }\n';
  fs.writeFileSync(w.hook, mine, { mode: 0o750 });
  const r = w.dolly('install', 'git-hooks');
  assert.equal(r.code, 0, r.err);
  const now = fs.readFileSync(w.hook, 'utf8');
  assert.ok(now.startsWith('#!/bin/bash\n# dolly:start\n'), now);
  assert.ok(now.endsWith('# dolly:end\n# my check\ngrep -q "JIRA-" "$1" || { echo "need a JIRA id" >&2; exit 1; }\n'));
  assert.equal(fs.statSync(w.hook).mode & 0o777, 0o750);
  assert.equal(w.dolly('install', 'git-hooks').out.includes('up-to-date'), true, 'a second install changes nothing');

  const refused = w.commit('no ticket');
  assert.notEqual(refused.status, 0, 'the user’s own check still decides');
  assert.match(refused.stderr, /need a JIRA id/);
  assert.equal(w.git('commit', '-q', '-m', 'JIRA-7 fix').status, 0);
  assert.equal(w.message(), `JIRA-7 fix\n\nDolly-Task: ${id}`);

  const plan = w.dolly('uninstall', 'git-hooks', '--dry-run');
  assert.match(plan.out, /would restore .*commit-msg — back to its exact bytes from before dolly/);
  assert.equal(w.dolly('uninstall', 'git-hooks', '--yes').code, 0);
  assert.equal(fs.readFileSync(w.hook, 'utf8'), mine);
  assert.equal(fs.statSync(w.hook).mode & 0o777, 0o750);
});

test('a hook dolly created goes on uninstall; one edited since keeps the edit and loses only dolly’s lines', (t) => {
  const w = world(t);
  w.task();
  w.dolly('install', 'git-hooks');
  assert.equal(w.dolly('uninstall', 'git-hooks', '--yes').code, 0);
  assert.equal(fs.existsSync(w.hook), false);

  w.dolly('install', 'git-hooks');
  fs.appendFileSync(w.hook, 'echo added later\n');
  const r = w.dolly('uninstall', 'git-hooks', '--yes');
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.readFileSync(w.hook, 'utf8'), '#!/bin/sh\necho added later\n');
});

test('hooks another tool owns are refused with the line to add by hand, and left untouched', (t) => {
  const w = world(t);
  w.task();
  const cases = [
    ['lefthook', '#!/bin/sh\n# lefthook\nexec lefthook run commit-msg "$@"\n', /lefthook manages it/],
    ['pre-commit', '#!/usr/bin/env bash\n# File generated by pre-commit: https://pre-commit.com\nexec pre-commit hook-impl\n', /pre-commit manages it/],
    ['python', '#!/usr/bin/env python3\nprint("hi")\n', /not a shell script \(\/usr\/bin\/env python3\)/],
  ];
  for (const [name, text, why] of cases) {
    fs.writeFileSync(w.hook, text, { mode: 0o755 });
    const r = w.dolly('install', 'git-hooks');
    assert.match(r.out, why, name);
    assert.match(r.out, /dolly hook commit-msg "\$1"/, `${name}: says what to add`);
    assert.equal(fs.readFileSync(w.hook, 'utf8'), text, name);
  }
  fs.rmSync(w.hook);
  fs.symlinkSync('../../elsewhere', w.hook);
  assert.match(w.dolly('install', 'git-hooks').out, /it is a symlink \(to \.\.\/\.\.\/elsewhere\) — dolly does not edit through one/);
  fs.unlinkSync(w.hook);
  fs.writeFileSync(w.hook, '#!/bin/sh\necho off\n', { mode: 0o644 });
  assert.match(w.dolly('install', 'git-hooks').out, /not executable, so git skips it/);
  fs.rmSync(w.hook);

  w.git('config', 'core.hooksPath', '.husky/_');
  assert.match(w.dolly('install', 'git-hooks').out, /husky manages this repo's hooks \(core\.hooksPath=\.husky\/_\).*\.husky\/commit-msg/);
  const shared = path.join(w.root, 'shared-hooks');
  w.git('config', 'core.hooksPath', shared);
  assert.match(w.dolly('install', 'git-hooks').out, /core\.hooksPath points outside this repo .*every repo using it/);
  assert.equal(fs.existsSync(shared), false);
  assert.equal(fs.existsSync(path.join(w.repo, '.husky')), false);

  // a hooks directory inside the repo is used as git would use it
  w.git('config', 'core.hooksPath', '.githooks');
  assert.match(w.dolly('install', 'git-hooks').out, /wrote .*\.githooks\/commit-msg \(core\.hooksPath=\.githooks\)/);
  w.git('config', '--unset', 'core.hooksPath');
  assert.equal(w.dolly('uninstall', 'git-hooks', '--yes').code, 0, 'found through the install record wherever it went');
  assert.equal(fs.existsSync(path.join(w.repo, '.githooks')), false, 'and the directory dolly made for it');
});

test('git-hooks is opt-in: never detected, project-only; doctor reports it and install refreshes it', (t) => {
  const w = world(t);
  w.task();
  fs.mkdirSync(path.join(w.repo, '.claude'));
  w.dolly('install');
  assert.equal(fs.existsSync(w.hook), false, '`dolly install` with nothing named leaves git alone');
  assert.match(w.dolly('install', 'git-hooks', '--global').out, /project-only/);
  assert.equal(fs.existsSync(w.hook), false);
  w.dolly('install', 'git-hooks');
  const doc = JSON.parse(w.dolly('doctor', '--json').out);
  const install = doc.groups.find((g) => g.id === 'install').findings;
  assert.ok(install.some((f) => f.code === 'installed' && /^git-hooks \(local/.test(f.message)), JSON.stringify(install));
  // an older dolly's lines: doctor says they differ, install brings them up to date
  fs.writeFileSync(w.hook, fs.readFileSync(w.hook, 'utf8').replace('dolly hook commit-msg', 'dolly hook commit-msg --old'));
  const stale = JSON.parse(w.dolly('doctor', '--json').out).groups.find((g) => g.id === 'install').findings;
  assert.ok(stale.some((f) => f.code === 'script-differs' && f.file === w.hook), JSON.stringify(stale));
  assert.match(w.dolly('install', 'git-hooks').out, /wrote/);
  assert.doesNotMatch(fs.readFileSync(w.hook, 'utf8'), /--old/);
});
