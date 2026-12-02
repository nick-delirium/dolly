// log.jsonl events v2 (store v9): old logs fold exactly as before; new events
// commute after a union; nothing in one bad line or one bad task stops the
// rest of the store.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { FUTURE_SLACK_MS, fold, readEvents, readEventsReport, renderFromLog } from '../dist/core/log.js';
import { demoteHeadings, parseFrontmatter, stringifyFrontmatter } from '../dist/core/md.js';
import { storeProblems } from '../dist/core/problems.js';
import { eventProblem } from '../dist/core/validate.js';
import { Store, taskSourceFiles } from '../dist/core/store.js';
import {
  addStep,
  createTask,
  criteriaList,
  handoffNote,
  logSection,
  reload,
  retitle,
  setCriterion,
  setStatus,
  updateSpec,
} from '../dist/core/task.js';
import { sandbox } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'dist', 'cli.js');
const logOf = (task) => path.join(task.dir, 'log.jsonl');
const lines = (task) => fs.readFileSync(logOf(task), 'utf8').split('\n').filter(Boolean);
const run = (sb, args, input) =>
  spawnSync(process.execPath, [CLI, ...args], { cwd: sb.dir, input, encoding: 'utf8', env: { ...process.env, DOLLY_DIR: sb.store, DOLLY_USER: 'tester', NO_COLOR: '1', DOLLY_NO_UPDATE_CHECK: '1' } });

/** two branches from one point: what each appended, and the union git makes of them */
function branches(task, a, b) {
  const common = fs.readFileSync(logOf(task), 'utf8');
  // each branch has its own spec.md (two rewrites of it conflict in git)
  const spec = path.join(task.dir, 'context', 'spec.md');
  const commonSpec = fs.readFileSync(spec, 'utf8');
  process.env.DOLLY_USER = 'alice';
  a();
  const ours = fs.readFileSync(logOf(task), 'utf8').slice(common.length);
  fs.writeFileSync(logOf(task), common);
  fs.writeFileSync(spec, commonSpec);
  process.env.DOLLY_USER = 'bob';
  b();
  fs.appendFileSync(logOf(task), ours);
  process.env.DOLLY_USER = 'tester';
  return reload(Store.open(), task);
}

/* ------------------------------ compatibility ----------------------------- */

test('a log written by v8 (event format v1) folds to the byte-identical task.md it always did', () => {
  // generated with the 1.0 build: a step mix, a planned task, two offline
  // branches concatenated, a whole-body event
  const dir = path.join(HERE, 'fixtures', 'v8-logs');
  const names = fs.readdirSync(dir);
  assert.ok(names.length >= 4);
  for (const name of names) {
    const want = fs.readFileSync(path.join(dir, name, 'task.md'), 'utf8');
    assert.equal(renderFromLog(path.join(dir, name)), want, `${name} renders as 1.0 rendered it`);
  }
});

test("every task in this repo's own store folds to the task.md committed beside its log", () => {
  // the store is the 1.0-era record of this project: read only, never written
  const tasks = path.join(HERE, '..', '.dolly', 'tasks');
  if (!fs.existsSync(tasks)) return;
  let n = 0;
  for (const name of fs.readdirSync(tasks)) {
    const dir = path.join(tasks, name);
    if (!fs.existsSync(path.join(dir, 'log.jsonl'))) continue;
    assert.equal(renderFromLog(dir), fs.readFileSync(path.join(dir, 'task.md'), 'utf8'), name);
    n++;
  }
  assert.ok(n > 0);
});

/* ------------------------------- commuting -------------------------------- */

test("both branches' first log lines survive a union (the first write is an append, not a replace)", (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'First lines' });
  const merged = branches(
    task,
    () => addStep(Store.open(), reload(Store.open(), task), { summary: 'ALICE-FIRST' }),
    () => addStep(Store.open(), reload(Store.open(), task), { summary: 'BOB-FIRST' }),
  );
  assert.match(logSection(merged), /ALICE-FIRST/);
  assert.match(logSection(merged), /BOB-FIRST/);
  assert.doesNotMatch(logSection(merged), /_no steps yet_/);
  assert.equal(merged.meta.steps, 2);
});

test('criteria ticked on two branches both stay ticked', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Ticks', criteria: ['one', 'two', 'three'] });
  const merged = branches(
    task,
    () => setCriterion(Store.open(), reload(Store.open(), task), 1, true),
    () => setCriterion(Store.open(), reload(Store.open(), task), 2, true),
  );
  assert.deepEqual(criteriaList(merged).map((c) => c.checked), [true, true, false]);
  const ev = lines(task).map((l) => JSON.parse(l)).filter((e) => e.crit);
  assert.deepEqual(ev.map((e) => e.crit[0].text).sort(), ['one', 'two'], 'a tick is keyed by the criterion');
});

/* ------------------------- criteria as keyed line ops ---------------------- */

/**
 * Two branches from one point, written in the same second (so only the tie
 * rule orders their equal clocks), folded both ways round: A's lines then B's,
 * as one merge direction leaves the file, and B's then A's, as the other does.
 */
function bothWays(task, a, b) {
  const common = fs.readFileSync(logOf(task), 'utf8');
  const spec = path.join(task.dir, 'context', 'spec.md');
  const commonSpec = fs.readFileSync(spec, 'utf8');
  const steps = path.join(task.dir, 'context', 'steps.jsonl');
  const commonSteps = fs.readFileSync(steps, 'utf8');
  const stepLines = [];
  const branch = (user, fn) => {
    process.env.DOLLY_USER = user;
    fn(reload(Store.open(), task));
    const mine = fs.readFileSync(logOf(task), 'utf8').slice(common.length);
    stepLines.push(fs.readFileSync(steps, 'utf8').slice(commonSteps.length));
    fs.writeFileSync(logOf(task), common);
    fs.writeFileSync(spec, commonSpec);
    fs.writeFileSync(steps, commonSteps);
    return mine;
  };
  const ours = branch('alice', a);
  const theirs = branch('bob', b);
  process.env.DOLLY_USER = 'tester';
  fs.writeFileSync(steps, commonSteps + stepLines.join(''));
  const sameSecond = (text) =>
    text
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.stringify({ ...JSON.parse(l), at: '2026-06-01T10:00:00Z' }) + '\n')
      .join('');
  const [A, B] = [sameSecond(ours), sameSecond(theirs)];
  const render = (first, second) => {
    fs.writeFileSync(logOf(task), common + first + second);
    return renderFromLog(task.dir);
  };
  const ba = render(B, A);
  const ab = render(A, B);
  return { ab, ba, merged: reload(Store.open(), task), events: (A + B).split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
}

const boxes = (task) => criteriaList(task).map((c) => `${c.checked ? 'x' : ' '} ${c.text}`);
const add = (...texts) => (task) => updateSpec(Store.open(), task, { addCriteria: texts });
const replaceWith = (...texts) => (task) => updateSpec(Store.open(), task, { criteria: texts, replaceCriteria: true });
const tick = (n) => (task) => setCriterion(Store.open(), task, n, true);
const busy = (k, then) => (task) => {
  // writes the other branch never saw, so this side's clock runs ahead
  for (let i = 0; i < k; i++) addStep(Store.open(), reload(Store.open(), task), { summary: `busy ${i}` });
  then(reload(Store.open(), task));
};

const CRITERIA_RACES = [
  ['add/add', add('alice criterion'), add('bob criterion'), (b) => {
    assert.equal(b.length, 3);
    assert.equal(b[0], '  csv has a header row');
    assert.deepEqual(b.slice(1).sort(), ['  alice criterion', '  bob criterion']);
  }],
  ['same-text add/add', add('same one'), add('same one'), (b) => assert.deepEqual(b, ['  csv has a header row', '  same one'])],
  ['add/tick', add('alice criterion'), tick(1), (b) => assert.deepEqual(b, ['x csv has a header row', '  alice criterion'])],
  ['tick/add', tick(1), add('bob criterion'), (b) => assert.deepEqual(b, ['x csv has a header row', '  bob criterion'])],
  ['add/remove', add('alice criterion'), replaceWith('bob replacement'), (b) => assert.deepEqual(b.sort(), ['  alice criterion', '  bob replacement'])],
  ['remove/tick', replaceWith('alice replacement'), tick(1), (b) => assert.deepEqual(b, ['  alice replacement'], 'no resurrection')],
  ['add/replace (replacer clock ahead)', add('alice criterion'), busy(3, replaceWith('bob two', 'csv has a header row')), (b) => {
    assert.deepEqual(b.filter((x) => x !== '  alice criterion'), ['  bob two', '  csv has a header row'], "bob's order holds");
    assert.ok(b.includes('  alice criterion'), 'a criterion the replacer never saw survives it');
  }],
  ['add/replace (adder clock ahead)', busy(3, add('alice criterion')), replaceWith('bob two'), (b) => assert.deepEqual(b.sort(), ['  alice criterion', '  bob two'])],
];

for (const [name, a, b, check] of CRITERIA_RACES) {
  test(`criteria race ${name}: both changes apply, and both merge directions fold to the same task.md`, (t) => {
    const sb = sandbox();
    t.after(sb.cleanup);
    const task = createTask(Store.open(), { title: 'Criteria race', criteria: ['csv has a header row'] });
    const { ab, ba, merged, events } = bothWays(task, a, b);
    assert.equal(ab, ba, 'the fold is a function of the event set, not of the file order');
    check(boxes(merged));
    assert.ok(!events.some((e) => e.sec?.['Success Criteria'] !== undefined), 'no whole-section write');
  });
}

test('an appended criterion is a keyed add, a replace names what it drops, a tick stays a flip', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Shapes', criteria: ['one', 'two'] });
  const last = () => JSON.parse(lines(task).pop());
  updateSpec(Store.open(), reload(Store.open(), task), { addCriteria: ['three'] });
  assert.deepEqual(last().crit, [{ add: 'three' }]);
  assert.equal(last().sec, undefined);
  setCriterion(Store.open(), reload(Store.open(), task), 2, true);
  assert.deepEqual(last().crit, [{ text: 'two', nth: 0, checked: true }], 'unchanged since v2');
  updateSpec(Store.open(), reload(Store.open(), task), { criteria: ['two', 'four'], replaceCriteria: true });
  assert.deepEqual(last().crit, [{ drop: 'one', nth: 0 }, { drop: 'three', nth: 0 }, { add: 'four' }]);
  assert.deepEqual(boxes(reload(Store.open(), task)), ['x two', '  four']);
  const taskMd = () => fs.readFileSync(path.join(task.dir, 'task.md'), 'utf8');
  assert.equal(taskMd(), renderFromLog(task.dir), 'the dropped "three", known only from its add op, does not hold the rendering back as a stray line');
  // a fresh task's placeholder goes by name too
  const fresh = createTask(Store.open(), { title: 'Fresh' });
  updateSpec(Store.open(), reload(Store.open(), fresh), { addCriteria: ['real'] });
  assert.deepEqual(JSON.parse(lines(fresh).pop()).crit, [{ drop: '_TBD_', nth: 0 }, { add: 'real' }]);
  // what no keyed op says (prose in the section) is still a section write, and still exact
  const prose = reload(Store.open(), task);
  prose.body = prose.body.replace('- [ ] four', '- [ ] four\n\nchecked by hand on staging');
  setStatus(Store.open(), prose, 'working');
  assert.match(last().sec['Success Criteria'], /checked by hand on staging/);
  assert.equal(taskMd(), renderFromLog(task.dir));
});

test('a criteria op that no longer finds its line is a no-op, never an error or a resurrection', () => {
  const base = { v: 2, at: '2026-01-01T00:00:00Z', by: 'a', base: { meta: { id: 'abcdefgh', slug: 's', title: 'T', status: 'todo', owner: 'a', collaborators: ['a'], tags: [], steps: 0, spec_version: 1, created: '2026-01-01T00:00:00Z', updated: '2026-01-01T00:00:00Z', sessions: [] }, body: '# x\n\n## Success Criteria\n\n- [ ] one\n\n## Log\n\n_no steps yet_\n' } };
  const ev = (c, crit) => ({ v: 2, at: '2026-01-02T00:00:00Z', by: 'b', c, crit });
  const crits = (events) => /## Success Criteria\n\n([\s\S]*?)\n\n## Log/.exec(fold(events).body)[1];
  assert.equal(crits([base, ev(1, [{ drop: 'one', nth: 0 }]), ev(2, [{ text: 'one', nth: 0, checked: true }]), ev(3, [{ drop: 'one', nth: 0 }])]), '');
  assert.equal(crits([base, ev(1, [{ drop: 'one', nth: 1 }, { add: 'two', checked: true }, { add: 'two' }])]), '- [ ] one\n- [x] two');
});

test('the event validator takes the keyed criteria ops and rejects malformed ones', () => {
  const ok = (crit) => eventProblem({ v: 2, at: '2026-01-01T00:00:00Z', by: 'a', c: 1, crit });
  assert.equal(ok([{ text: 'a', nth: 0, checked: true }, { add: 'b' }, { add: 'c', checked: true }, { drop: 'd', nth: 2 }]), null);
  for (const bad of [
    [{ add: 'two\nlines' }],
    [{ add: 'x\r' }],
    [{ add: 7 }],
    [{ add: 'x', checked: 'yes' }],
    [{ drop: 'd' }],
    [{ drop: 'd', nth: -1 }],
    [{ drop: 'd', nth: 0, add: 'e' }],
    [{ text: 'a', nth: 0, checked: true, drop: 'a' }],
    [{ nth: 0 }],
    ['add'],
  ]) assert.match(ok(bad) ?? '', /crit/, JSON.stringify(bad));
});

test('two offline spec bumps are one version, not a sum', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Spec' });
  const merged = branches(
    task,
    () => updateSpec(Store.open(), reload(Store.open(), task), { full: 'A2' }),
    () => updateSpec(Store.open(), reload(Store.open(), task), { full: 'B2' }),
  );
  assert.equal(merged.meta.spec_version, 2);
});

test('a whole-body replace never erases a log line it did not see', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Replace' });
  addStep(Store.open(), reload(Store.open(), task), { summary: 'common' });
  const merged = branches(
    task,
    () => addStep(Store.open(), reload(Store.open(), task), { summary: 'ALICE-LINE' }),
    () => {
      setStatus(Store.open(), reload(Store.open(), task), 'working');
      // a writer whose change no finer op expresses (a new section in the
      // middle), clocked after alice's line it never saw
      const t2 = reload(Store.open(), task);
      t2.body = t2.body.replace('## Full Context', '## Notes\n\nbob notes\n\n## Full Context');
      setStatus(Store.open(), t2, 'validating');
    },
  );
  const bodyEvent = lines(task).map((l) => JSON.parse(l)).find((e) => e.body);
  assert.ok(bodyEvent, 'the change went in as a whole-body event');
  assert.match(merged.body, /bob notes/);
  assert.match(logSection(merged), /ALICE-LINE/, "alice's line came back after the replace");
  assert.match(logSection(merged), /status todo → working/);
  assert.match(logSection(merged), /status working → validating/);
  assert.ok(bodyEvent.c > JSON.parse(lines(task).find((l) => l.includes('ALICE-LINE'))).c, 'the replace came after it');
  assert.equal((logSection(merged).match(/common/g) ?? []).length, 1, 'nothing doubled');
});

/* ---------------------------------- clocks -------------------------------- */

test('a skewed clock cannot freeze `updated` or outrank a later write', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Skew' });
  const future = new Date(Date.now() + 2 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const merged = branches(
    task,
    // a teammate whose machine runs two days ahead
    () => fs.appendFileSync(logOf(task), `${JSON.stringify({ v: 2, at: future, by: 'skewed', c: 1, set: { status: 'working' } })}\n`),
    // concurrently, and genuinely later
    () => setStatus(Store.open(), reload(Store.open(), task), 'validating'),
  );
  assert.equal(merged.meta.status, 'validating', 'the future stamp loses the tie');
  assert.ok(Date.parse(merged.meta.updated) <= Date.now() + FUTURE_SLACK_MS, '`updated` is not in the future');
  // and the next local write is stamped with its own clock, ordered after both
  setStatus(Store.open(), merged, 'working');
  const last = JSON.parse(lines(task).pop());
  assert.ok(Date.parse(last.at) <= Date.now() + 1000);
  assert.equal(last.c, 2);
  assert.equal(reload(Store.open(), task).meta.status, 'working');
  assert.ok(readEventsReport(task.dir).problems.some((p) => p.code === 'future'), 'the skew is reported');
});

/* ----------------------------- safe appends ------------------------------- */

test('a torn last line does not swallow the next write', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Torn' });
  fs.appendFileSync(logOf(task), '{"v":2,"at":"2026-12-01T00:00:00Z","by":"x","c":9,"log":"\\n- tor');
  addStep(Store.open(), reload(Store.open(), task), { summary: 'AFTER-TORN', detail: 'and its body' });
  assert.match(logSection(reload(Store.open(), task)), /AFTER-TORN/);
  const raw = fs.readFileSync(logOf(task), 'utf8');
  assert.ok(raw.endsWith('\n'));
  assert.match(raw, /- tor\n\{/, 'the torn line stays on its own line');
  assert.ok(readEventsReport(task.dir).problems.some((p) => p.code === 'bad-json'), 'and is reported');
  const steps = fs.readFileSync(path.join(task.dir, 'context', 'steps.jsonl'), 'utf8');
  assert.ok(steps.endsWith('\n') && steps.includes('and its body'));
});

test('a log that lost its base line is never restarted on top of its history', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Base lost' });
  for (let i = 0; i < 4; i++) addStep(Store.open(), reload(Store.open(), task), { summary: `s${i}` });
  fs.writeFileSync(logOf(task), `${lines(task).slice(1).join('\n')}\n`);
  // still readable: from the last rendering
  const t2 = Store.open().resolve(task.meta.id);
  assert.equal(t2.meta.steps, 4);
  assert.throws(() => addStep(Store.open(), t2, { summary: 'after' }), /no usable base line .* restore it from git/);
  assert.equal(lines(task).length, 4, 'nothing appended');
  assert.ok(storeProblems(Store.open()).some((p) => p.code === 'no-base' && p.severity === 'error'));
  // an EMPTY log has nothing to replay: it starts over
  fs.writeFileSync(logOf(task), '');
  addStep(Store.open(), Store.open().resolve(task.meta.id), { summary: 'restart' });
  assert.equal(reload(Store.open(), task).meta.steps, 5);
});

test('the first base line in the file starts the task; a later one is ignored however early its date', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Real one' });
  const hijack = JSON.parse(lines(task)[0]);
  hijack.at = '1999-01-01T00:00:00Z';
  hijack.base.meta.title = 'HIJACKED';
  fs.appendFileSync(logOf(task), `${JSON.stringify(hijack)}\n`);
  assert.equal(reload(Store.open(), task).meta.title, 'Real one');
  assert.ok(readEventsReport(task.dir).problems.some((p) => p.code === 'extra-base' && p.line === 2));
});

/* ----------------------------- fault isolation ---------------------------- */

test('one malformed event costs that line, never the task or the store', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const bad = createTask(Store.open(), { title: 'Has bad lines' });
  const good = createTask(Store.open(), { title: 'Innocent bystander' });
  addStep(Store.open(), reload(Store.open(), bad), { summary: 'kept' });
  // the finding's repro, and its cousins
  for (const l of [
    '{"v":1,"at":"2026-01-01T00:00:00Z","by":"x","base":{}}',
    '{"v":2,"at":"2026-12-01T00:00:00Z","by":"x","c":5,"add":{"collaborators":"not-a-list"}}',
    '{"v":2,"at":"2026-12-01T00:00:00Z","by":"x","c":6,"set":{"id":"../../escape"}}',
    '{"v":7,"at":"2026-12-01T00:00:00Z","by":"x","c":7,"log":"from the future"}',
    'not json at all',
  ]) fs.appendFileSync(logOf(bad), `${l}\n`);
  const t2 = reload(Store.open(), bad);
  assert.equal(t2.meta.id, bad.meta.id);
  assert.match(logSection(t2), /kept/);
  const probs = readEventsReport(bad.dir).problems;
  assert.equal(probs.length, 5, probs.map((p) => p.message).join('; '));
  assert.ok(probs.some((p) => /from a newer dolly/.test(p.message)));

  assert.equal(run(sb, ['board']).status, 0);
  assert.equal(run(sb, ['step', good.meta.id, '-m', 'still works']).status, 0);
  assert.match(run(sb, ['context', good.meta.id]).stdout, /still works/);
});

test('a task that cannot be read is shown as broken; the board, other tasks, session start and MCP keep working', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const broken = createTask(Store.open(), { title: 'Broken one' });
  const ok = createTask(Store.open(), { title: 'Fine one' });
  setStatus(Store.open(), reload(Store.open(), ok), 'working');
  // a base whose meta is unusable, and no rendering to fall back to
  fs.writeFileSync(logOf(broken), '{"v":1,"at":"2026-01-01T00:00:00Z","by":"x","base":{"meta":{"id":"x"},"body":""}}\n{"v":2,"at":"2026-01-01T00:00:00Z","by":"x","c":1,"log":"y"}\n');
  fs.rmSync(path.join(broken.dir, 'task.md'));

  const report = Store.open().loadTasksReport();
  assert.deepEqual(report.tasks.map((x) => x.meta.id), [ok.meta.id]);
  assert.equal(report.broken.length, 1);
  const board = run(sb, ['board']);
  assert.equal(board.status, 0);
  assert.match(board.stdout, /BROKEN/);
  assert.match(board.stdout, new RegExp(`${broken.meta.id}-broken-one`));
  assert.match(board.stdout, /Fine one/);
  assert.match(JSON.stringify(JSON.parse(run(sb, ['board', '--json']).stdout).broken), /broken-one/);
  assert.match(run(sb, ['context', broken.meta.id]).stderr, /cannot be read/);

  const ss = run(sb, ['hook', 'session-start'], '{}');
  assert.equal(ss.status, 0);
  assert.match(ss.stdout, /Fine one/, 'session start still injects context');

  const mcp = run(sb, ['mcp'], [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'dolly_board', arguments: {} } }),
  ].join('\n') + '\n');
  const replies = mcp.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.match(replies.find((r) => r.id === 2).result.content[0].text, /Fine one[\s\S]*BROKEN|BROKEN[\s\S]*Fine one/);
  assert.ok(storeProblems(Store.open()).some((p) => p.code === 'unreadable' && /broken-one/.test(p.file)));
});

test('a broken header marker refuses writes to that task only', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Orphan header' });
  const other = createTask(Store.open(), { title: 'Other' });
  const ls = lines(task);
  const base = JSON.parse(ls[0]);
  base.base.body = base.base.body.replace('<!-- /dolly:header -->\n', '');
  fs.writeFileSync(logOf(task), `${[JSON.stringify(base), ...ls.slice(1)].join('\n')}\n`);
  assert.equal(Store.open().loadTasks().length, 2, 'it still reads');
  assert.throws(() => addStep(Store.open(), reload(Store.open(), task), { summary: 'x' }), /no matching "<!-- \/dolly:header -->"/);
  addStep(Store.open(), reload(Store.open(), other), { summary: 'fine' });
  assert.ok(storeProblems(Store.open()).some((p) => p.code === 'header-markers'));
});

/* ------------------------------ crash windows ----------------------------- */

test('retitle checks everything before it writes, and never builds a path from a bad id', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const a = createTask(Store.open(), { title: 'Alpha' });
  const b = createTask(Store.open(), { title: 'Beta' });
  // a directory already sits where a retitle would move b
  fs.mkdirSync(path.join(path.dirname(b.dir), `${b.meta.id}-alpha-two`));
  const before = fs.readFileSync(logOf(b), 'utf8');
  assert.throws(() => retitle(Store.open(), reload(Store.open(), b), 'Alpha two'), /already exists/);
  assert.equal(fs.readFileSync(logOf(b), 'utf8'), before, 'the title was not saved first');
  const evil = reload(Store.open(), a);
  evil.meta.id = '../../escape';
  assert.throws(() => retitle(Store.open(), evil, 'Elsewhere'), /not a task id/);
  assert.ok(fs.existsSync(a.dir));
});

test('a spec bump whose event never landed does not reuse its version number', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Crashed bump', specFull: 'v1 text' });
  updateSpec(Store.open(), reload(Store.open(), task), { full: 'v2 text' });
  // the crash: spec.md says v2, the event saying so is gone
  fs.writeFileSync(logOf(task), `${lines(task).slice(0, -1).join('\n')}\n`);
  assert.equal(reload(Store.open(), task).meta.spec_version, 1);
  assert.ok(storeProblems(Store.open()).some((p) => p.code === 'spec-ahead'));
  assert.equal(updateSpec(Store.open(), reload(Store.open(), task), { full: 'v3 text' }), 3);
  const spec = fs.readFileSync(path.join(task.dir, 'context', 'spec.md'), 'utf8');
  assert.match(spec, /## v2 — [^\n]*\n\n> superseded by v3\n\nv2 text/, 'the crashed v2 is history under its own number');
});

test('a step body written just before a crash is kept, numbered past, and reported', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Crash after the body' });
  addStep(Store.open(), reload(Store.open(), task), { summary: 'one', detail: 'ONE' });
  // the crash: the body landed in steps.jsonl, its log line never did
  fs.writeFileSync(logOf(task), `${lines(task).slice(0, -1).join('\n')}\n`);
  assert.equal(reload(Store.open(), task).meta.steps, 0);
  const orphan = storeProblems(Store.open()).find((p) => p.code === 'orphan-step');
  assert.ok(orphan, 'doctor names it');
  assert.match(orphan.message, /0001-tester~\w{4} has no line in the log/);
  assert.equal(addStep(Store.open(), reload(Store.open(), task), { summary: 'two', detail: 'TWO' }), 2, 'its number is not reused');
});

test('a task names the files it is read from, and the ones rendered from them', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Sources' });
  const rel = (fs_) => fs_.map((f) => path.relative(task.dir, f));
  assert.deepEqual(rel(taskSourceFiles(task.dir).sources), ['log.jsonl', 'context/steps.jsonl']);
  assert.deepEqual(rel(taskSourceFiles(task.dir).renderings), ['task.md', 'context/steps.md', 'context/steps.compacted.md']);
  fs.rmSync(path.join(task.dir, 'context', 'steps.jsonl'));
  assert.deepEqual(rel(taskSourceFiles(task.dir).sources), ['log.jsonl', 'context/steps.md', 'context/steps.compacted.md', 'context/steps']);
});

/* ---------------------------------- small --------------------------------- */

test('a title quoting the header marker keeps its whole H1', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Fix <!-- dolly:header --> parsing' });
  const h1 = reload(Store.open(), task).body.split('\n').find((l) => l.startsWith('# '));
  assert.equal(h1, `# ${task.meta.id} · Fix <!-- dolly:header --> parsing`);
  addStep(Store.open(), reload(Store.open(), task), { summary: 'still writable' });
});

test('a frontmatter value holding U+2028 keeps its key', () => {
  const fm = stringifyFrontmatter({ title: 'a b', x: 1 });
  assert.equal(parseFrontmatter(fm).front.title, 'a b');
  assert.equal(parseFrontmatter(fm).front.x, 1);
});

test('a note on a task already in that status is not logged as a transition', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Noop' });
  setStatus(Store.open(), task, 'validating', 'first handoff');
  setStatus(Store.open(), reload(Store.open(), task), 'validating', 'check the second thing too');
  const log = logSection(reload(Store.open(), task));
  assert.doesNotMatch(log, /validating → validating/);
  assert.match(log, /status validating \(unchanged\)\. check the second thing too/);
  assert.equal(handoffNote(reload(Store.open(), task), 'validating'), 'check the second thing too', 'the newest handoff note still counts');
});

test('`## ` inside a fenced block is still demoted (deferred: section boundaries are line-start `## `)', () => {
  // documented, not fixed: a fence-aware section parser changes how every
  // existing task folds whenever content holds an unbalanced fence
  assert.equal(demoteHeadings('```sh\n## build\n```'), '```sh\n### build\n```');
});

test('fold ignores the order lines landed in a file when their clocks say otherwise', () => {
  const base = { v: 2, at: '2026-01-01T00:00:00Z', by: 'a', base: { meta: { id: 'abcdefgh', slug: 's', title: 'T', status: 'todo', owner: 'a', collaborators: ['a'], tags: [], steps: 0, spec_version: 1, created: '2026-01-01T00:00:00Z', updated: '2026-01-01T00:00:00Z', sessions: [] }, body: '# x\n\n## Log\n\n_no steps yet_\n' } };
  const e1 = { v: 2, at: '2026-01-02T00:00:00Z', by: 'a', c: 1, set: { status: 'working' } };
  const e2 = { v: 2, at: '2026-01-01T12:00:00Z', by: 'b', c: 2, set: { status: 'validating' } };
  // c orders, whatever the wall clocks say
  assert.equal(fold([base, e1, e2]).meta.status, 'validating');
  assert.equal(fold([base, e2, e1]).meta.status, 'working', 'fold applies in the order it is given; readEvents sorts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-fold-'));
  try {
    fs.writeFileSync(path.join(dir, 'log.jsonl'), [base, e2, e1].map((e) => JSON.stringify(e)).join('\n') + '\n');
    assert.equal(fold(readEvents(dir)).meta.status, 'validating');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
