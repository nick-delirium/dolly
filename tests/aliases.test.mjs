// One person, two handles: the shared config's `aliases` folds them wherever
// "you" or an owner is read — never by rewriting what was recorded.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { resolveStepId } from '../dist/core/compact.js';
import { aliasMap, aliasProblems, canonicalUser, handlesOf } from '../dist/core/identity.js';
import { Store, currentTask } from '../dist/core/store.js';
import { createTask, reload, setStatus } from '../dist/core/task.js';
import { sandbox } from './helpers.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

function as(user, fn) {
  const prev = process.env.DOLLY_USER;
  process.env.DOLLY_USER = user;
  try {
    return fn(Store.open());
  } finally {
    process.env.DOLLY_USER = prev;
  }
}

function withAliases(store, aliases) {
  const file = path.join(store.root, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), aliases }, null, 2));
}

test('aliases fold one level, first claim wins, and bad entries are ignored', () => {
  const config = { aliases: { alice: ['alice-old', 'alice', 7], bob: ['alice-old'], 'alice-old': ['ally'] } };
  assert.deepEqual([...aliasMap(config)], [['alice-old', 'alice'], ['ally', 'alice-old']]);
  assert.equal(canonicalUser(config, 'alice-old'), 'alice');
  assert.equal(canonicalUser(config, 'carol'), 'carol');
  assert.deepEqual(handlesOf(config, 'alice'), ['alice', 'alice-old']);
  assert.deepEqual(handlesOf(config, 'alice-old'), ['alice-old', 'alice']);
  assert.deepEqual(aliasMap({}), new Map());
  assert.deepEqual(aliasMap({ aliases: ['x'] }), new Map());
  const problems = aliasProblems(config).map((p) => p.message);
  assert.ok(problems.some((m) => /aliases\.alice holds entries that are not handles/.test(m)));
  assert.ok(problems.some((m) => /aliases\.alice lists itself/.test(m)));
  assert.ok(problems.some((m) => /"alice-old" is an alias of both @alice and @bob/.test(m)));
  assert.ok(problems.some((m) => /@alice-old has aliases but is itself an alias of @alice/.test(m)));
  assert.deepEqual(aliasProblems({}), []);
});

test('board, --mine, current and "your step 13" treat both handles as you; history keeps its handle', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const store = Store.open();
  store.init();
  withAliases(store, { tester: ['tester-old'] });
  const mine = as('tester-old', (s) => createTask(s, { title: 'Old handle task' }));
  as('tester-old', (s) => setStatus(s, reload(s, mine), 'working'));
  const theirs = as('bob', (s) => createTask(s, { title: 'Teammate task' }));
  as('bob', (s) => setStatus(s, reload(s, theirs), 'working'));

  const run = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: sb.dir, encoding: 'utf8', env: { ...process.env, DOLLY_USER: 'tester', NO_COLOR: '1' } }).stdout;
  const board = run(['board']);
  assert.match(board, new RegExp(`${mine.meta.id}  Old handle task  @tester  `), 'shown under the canonical handle');
  assert.doesNotMatch(board, /@tester-old/);
  const minePlain = run(['board', '--mine']);
  assert.match(minePlain, /Old handle task/);
  assert.doesNotMatch(minePlain, /Teammate task/);

  const s = Store.open();
  const cur = currentTask(s.loadTasks(), s.config, { user: 'tester' });
  assert.equal(cur.meta.id, mine.meta.id, 'your task under the old handle, not the newer teammate one');

  // nothing recorded was rewritten
  assert.match(fs.readFileSync(path.join(reload(s, mine).dir, 'task.md'), 'utf8'), /owner: tester-old/);
  assert.match(run(['context', mine.meta.id]), /· @tester ·/);

  const ids = ['0013-tester-old~abcd', '0013-bob~efgh'];
  assert.equal(resolveStepId(ids, '13', handlesOf(s.config, 'tester')), '0013-tester-old~abcd');
  assert.throws(() => resolveStepId(ids, '13', 'tester'), /ambiguous/, 'without the alias it is anyone\'s 13');
});
