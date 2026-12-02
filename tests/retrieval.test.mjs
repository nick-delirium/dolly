// Recall quality: word forms, identifiers, scripts without spaces, typos that
// are real words, title-only hits, decisions written in prose, and --since
// across stamp formats. The last test is a small fixed evaluation set over a
// synthetic store — each query names the line that must rank in the top 3.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parseSinceArg, saveDream } from '../dist/core/dream.js';
import { addPlanQA, startPlan } from '../dist/core/plan.js';
import { setProjectSection } from '../dist/core/project.js';
import { parseSince, recall, stem, tokenize } from '../dist/core/recall.js';
import { Store } from '../dist/core/store.js';
import { addStep, createTask, reload } from '../dist/core/task.js';
import { stampMs } from '../dist/core/time.js';
import { sandbox } from './helpers.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

function note(title, summary, detail, extra = {}) {
  const store = Store.open();
  const task = createTask(store, { title, ...extra });
  addStep(Store.open(), reload(Store.open(), task), { summary, detail });
  return task;
}

const top = (res, n = 3) => res.hits.slice(0, n);

test('a verb meets its inflections and its -tion noun: merge/merged, cache/cached, migrate/migration', () => {
  for (const [a, b] of [
    ['merge', 'merged'],
    ['merge', 'merging'],
    ['merges', 'merged'],
    ['cache', 'cached'],
    ['cache', 'caches'],
    ['store', 'stored'],
    ['parse', 'parsed'],
    ['migrate', 'migrated'],
    ['migrate', 'migration'],
    ['compact', 'compaction'],
    ['copy', 'copied'],
  ]) {
    assert.equal(stem(a), stem(b), `${a} ~ ${b}`);
  }
  // short words and words that only look inflected stay themselves
  for (const w of ['need', 'speed', 'string', 'status', 'use', 'log']) assert.equal(stem(w), w);
});

test('an identifier is found by its words, and by itself', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  Store.open().init();
  const a = note('Log writes', 'Every write goes through saveTask now.', '## How\n\nThe one choke point is `saveTask(task, by?)` in task.ts.');
  note('Unrelated', 'Tasks are saved on exit.', '## Notes\n\nWe save the task list to disk.');
  note('Review gate', 'Humans only', '## Why\n\n`notAHuman()` decides who may run review; `HTTPServer` and `parseJSON` are fine too.');
  const toks = tokenize('saveTask notAHuman() HTTPServer parseJSON IDs');
  for (const x of ['savetask', 'task', 'notahuman', 'human', 'httpserver', 'http', 'server', 'parsejson', 'json', 'ids']) assert.ok(toks.includes(x), x);

  const res = recall([Store.open()], 'save task');
  assert.equal(res.hits[0].task.meta.id, a.meta.id, 'the identifier spelled apart outranks the loose words');
  assert.match(res.hits[0].snippet, /saveTask/);
  assert.match(recall([Store.open()], 'saveTask').hits[0].snippet, /saveTask/);
  assert.match(recall([Store.open()], 'not a human').hits[0].snippet, /notAHuman/);
});

test('CJK text is searched by character pairs, and Cyrillic words meet their inflections', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  Store.open().init();
  note('多语言', '数据库迁移完成', '## 说明\n\n我们把数据库迁移到新的格式。');
  note('Кэш', 'Сделали кэш задач', '## Заметки\n\nМиграции хранилища теперь идут через кэш.');
  assert.ok(tokenize('数据库迁移').includes('迁移'));
  const zh = recall([Store.open()], '迁移');
  assert.ok(zh.hits.length >= 1 && /迁移/.test(zh.hits[0].snippet), 'a word inside a run without spaces');
  assert.deepEqual(zh.fuzzy, {});
  const ru = recall([Store.open()], 'миграция');
  assert.ok(ru.hits.some((h) => /Миграции/.test(h.snippet)), 'another case of the same word');
  assert.deepEqual(ru.fuzzy, {}, 'found by its stem, not by the typo corrector');
  assert.ok(recall([Store.open()], 'кэша').hits.length >= 1);
});

test('a real word the store never used is suggested, never searched as another', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  Store.open().init();
  note('Words', 'test line must warn npm part', '## Body\n\nWe test each line; it must warn via npm when a part is missing.');
  for (const w of ['jest', 'lint', 'rust', 'yarn', 'pnpm', 'port']) {
    const res = recall([Store.open()], w);
    assert.deepEqual(res.fuzzy, {}, `${w} was not rewritten`);
    assert.equal(res.hits.length, 0, `${w}: no hits for another word`);
    assert.ok(res.suggest[w]?.length, `${w}: a suggestion instead`);
  }
  const out = execFileSync(process.execPath, [CLI, 'recall', 'jest'], {
    cwd: sb.dir,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
  assert.match(out, /no matches for "jest"; did you mean "test"\?/);
});

test('a typo is still corrected when it is clearly one', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  Store.open().init();
  note('Compaction', 'Compaction moves bodies aside', '## Notes\n\nThe migration is idempotent; compaction keeps bytes.');
  assert.deepEqual(recall([Store.open()], 'compactoin').fuzzy, { compactoin: 'compaction' }, 'two letters swapped');
  assert.deepEqual(recall([Store.open()], 'idempotnet').fuzzy, { idempotnet: 'idempotent' });
  assert.deepEqual(recall([Store.open()], 'migraiton').fuzzy, { migraiton: 'migration' });
  assert.ok(recall([Store.open()], 'migraiton').hits.length > 0);
});

test('a title is not a hit of its own when the task says the words in its content', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  Store.open().init();
  const store = Store.open();
  const a = createTask(store, { title: 'Ranking quality', specShort: 'Make recall ranking better.', specFull: '# Ranking quality\n\n## Problem\n\nRanking quality is poor: titles crowd the top.' });
  const bare = createTask(Store.open(), { title: 'Bare ranking quality idea' });
  const res = recall([Store.open()], 'ranking quality');
  assert.ok(!/^#\s/.test(res.hits[0].snippet), `top hit is content, not a title: ${res.hits[0].snippet}`);
  assert.equal(res.hits[0].task.meta.id, a.meta.id);
  assert.equal(res.hits.filter((h) => /^# Ranking quality$/.test(h.snippet)).length, 0, "the spec's own H1 is never a hit");
  assert.ok(res.hits.some((h) => h.task.meta.id === bare.meta.id), 'a task with only a title is still found');
});

test('--kind decision reads the prose, not only the headings', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  Store.open().init();
  const a = note('Home isolation', 'Isolated test homes', '## Test homes\n\nRejected: setting HOME in one helper — half the files never import it.');
  const b = note('Storage', 'Markdown stays', '## Storage\n\nA database was considered and rejected; markdown in git stays the source of truth.');
  const c = note('Locks', 'One lock', '## Decisions\n\n### Lock file over flock\n\nflock is not portable.');
  note('Parser', 'Parser rejects junk', '## Input\n\nThe parser rejects a flag it does not know.');
  const res = recall([Store.open()], 'rejected', { kinds: ['decision'] });
  const ids = res.hits.map((h) => h.task.meta.id);
  assert.ok(ids.includes(a.meta.id) && ids.includes(b.meta.id), 'labelled lines and "considered and rejected"');
  assert.equal(res.hits.length, 2, 'a verb that only describes code is not a decision');
  const nested = recall([Store.open()], 'portable', { kinds: ['decision'] });
  assert.equal(nested.hits[0]?.task.meta.id, c.meta.id, 'a section under ## Decisions is one');
  assert.ok(nested.hits[0].decision);
});

test('--since compares instants: a January week dream is outside 30 days in December', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const store = Store.open();
  store.init();
  const now = Date.parse('2026-12-02T12:00:00Z');
  saveDream(store, '### What happened\n- quokka work', { through: '2026-01-11T12:00:00Z', week: '2026-W02', now });
  saveDream(store, '### What happened\n- quokka work', { through: '2026-12-01T12:00:00Z', now });
  const res = recall([Store.open()], 'quokka', { since: parseSince('30d', now) });
  assert.deepEqual(res.hits.map((h) => h.label), ['dream 2026-12-01'], 'W02 sorted after 2026-1… as a string and slipped through');
  assert.ok(Number.isFinite(stampMs('2026-W02')) && stampMs('2026-W02') < stampMs('2026-01-12'), 'a week ends on its Sunday');
  // one window grammar for recall and dream
  assert.equal(Date.parse(parseSince('12h', now)), now - 12 * 3_600_000);
  assert.equal(parseSinceArg('1m', now), now - 30 * 86_400_000);
  assert.throws(() => parseSince('soon'), /--since takes 12h, 3d, 2w, 6m or a date/);
});

test('fixed evaluation: each query ranks its answer in the top 3', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  Store.open().init();
  const store = Store.open();
  const T = {};
  T.merge = note('Union merges', 'Merged branches keep every line', '## What broke\n\nHand-merged steps.md with a duplicated block id is refused, never guessed.');
  T.migrate = note('Schema chain', 'Schema chain is ordered', '## Story\n\nThe store had been migrated by hand earlier, so the stamp said 1.');
  T.cache = note('Line numbers', 'Hits carry path:line', '## Choice\n\nStale line numbers are computed at query time, never cached.');
  T.camel = note('Event log', 'Writes go through one function', '## Design\n\nEvery writer calls `saveTask(task)`, which appends one event.');
  T.locate = note('Legacy store', 'Old stores still found', '## Detail\n\n`locateStore` still finds `.dollie/` and flags it legacy.');
  T.decision = note('Test homes', 'Tests run isolated', '## Notes\n\nRejected: one shared helper — most files never import it.');
  T.topic = note('Release channel', 'Snapshots ship on next', '## Publish\n\nPre-release snapshots ship via the npm `next` dist-tag.');
  T.title = createTask(Store.open(), { title: 'Fewer commands', specShort: 'Delete dead commands and merge weak ones; fewer commands for agents to learn.' });
  T.plan = startPlan(Store.open(), 'Search memory', 'find old decisions');
  addPlanQA(Store.open(), reload(Store.open(), T.plan), 'Use a database for memory?', 'No: markdown in git stays the source of truth.');
  setProjectSection(store, 'Invariants', '- Steps are append-only.\n- Every write goes through one lock.');
  // noise around them: the same words in passing
  for (let i = 0; i < 6; i++) {
    note(`Filler ${i}`, `Store merge cache work ${i}`, `## Notes ${i}\n\nThe store and the cache and a merge and a task were mentioned in passing, line ${i}.`);
  }

  const SET = [
    ['hand merge duplicate block', T.merge, /Hand-merged/],
    ['store migrate by hand', T.migrate, /migrated by hand/],
    ['cache line numbers', T.cache, /never cached/],
    ['save task', T.camel, /saveTask/],
    ['locate store', T.locate, /locateStore/],
    ['rejected helper', T.decision, /Rejected:/],
    ['next dist-tag', T.topic, /dist-tag/],
    ['fewer commands', T.title, /^(?!#)/],
    ['database memory', T.plan, /database/i],
  ];
  const missed = [];
  for (const [q, task, re] of SET) {
    const res = recall([Store.open()], q);
    if (!top(res).some((h) => h.task?.meta.id === task.meta.id && re.test(h.snippet))) {
      missed.push(`${q}: ${top(res).map((h) => `${h.task?.meta.id ?? '-'} ${h.snippet.slice(0, 50)}`).join(' | ')}`);
    }
  }
  assert.deepEqual(missed, []);
  // a title answers only below what its task actually says
  const early = [];
  for (const [q] of SET) {
    const hits = recall([Store.open()], q).hits;
    hits.forEach((h, i) => {
      if (!/^#\s/.test(h.snippet)) return;
      const own = (x) => x.task?.meta.id === h.task?.meta.id && !/^#\s/.test(x.snippet);
      // its task's best content comes first, or it has none that matched
      if (i === 0 || (hits.some(own) && !hits.slice(0, i).some(own))) early.push(`${q}: ${h.snippet}`);
    });
  }
  assert.deepEqual(early, [], 'no title first, and none above its own task\'s best content');
});
