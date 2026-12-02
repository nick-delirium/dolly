// The gates that keep a task honest — the plan gate, the criteria list, the
// human-only close, `reindex --rebuild` — and the argument parsing that feeds
// them: none of them may pass on junk, drop work silently, or take an agent
// for a person.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { checkPlan, finalizePlan, setPlanSection, startPlan } from '../dist/core/plan.js';
import { stepLogFile } from '../dist/core/steplog.js';
import { Store } from '../dist/core/store.js';
import { addStep, createTask, criteriaList, logSection, reload, setCriterion, stepEntries, stepsFile, updateSpec } from '../dist/core/task.js';
import { agentMarker, notAHuman } from '../dist/core/tty.js';
import { applyReindex } from '../dist/reindex.js';
import { sandbox } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');

function run(cwd, args, { input, env = {} } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: { ...process.env, DOLLY_USER: 'tester', NO_COLOR: '1', DOLLY_NO_UPDATE_CHECK: '1', ...env },
  });
  return { out: r.stdout ?? '', err: r.stderr ?? '', code: r.status };
}

/* ------------------------------- plan gate -------------------------------- */

const GOOD = {
  Problem: 'Support scrolls 400 replays to find EU Safari bugs.',
  Goal: 'Replay list filterable by country and browser.',
  Scope: '**In:**\n\n- country filter\n\n**Out:**\n\n- device filter',
  'Success Criteria': '- [ ] country filter returns only matching sessions',
  Changes: '- `api/search.ts` — where clauses',
  Risks: 'Index write cost.',
  'Test Plan': 'Unit: clause builder.',
  'Open Questions': 'none',
};

function planned(overrides = {}) {
  const store = Store.open();
  const task = startPlan(store, 'Gated plan', 'x');
  for (const [k, v] of Object.entries({ ...GOOD, ...overrides })) setPlanSection(Store.open(), reload(Store.open(), task), k, v);
  return reload(Store.open(), task);
}

test('the plan gate passes a real plan and blocks every kind of junk answer', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  assert.equal(checkPlan(Store.open(), planned()).ok, true, 'a real plan passes');
  const junk = {
    'a lone period': { Problem: '.' },
    'a dash': { Goal: '-' },
    'TBD with a dot': { Risks: 'TBD.' },
    'N/A outside Open Questions': { 'Test Plan': 'N/A' },
    'a TBD left under Out': { Scope: '**In:**\n\n- country filter\n\n**Out:**\n\n- _TBD_' },
    'one real line next to a TBD': { Changes: '- `api/search.ts`\n- _TBD_' },
    'an empty checkbox criterion': { 'Success Criteria': '- [ ] -' },
    'a bracket pair': { 'Success Criteria': '- []' },
    'criteria that are not checkboxes': { 'Success Criteria': 'it should be fast' },
  };
  for (const [what, override] of Object.entries(junk)) {
    const c = checkPlan(Store.open(), planned(override));
    assert.equal(c.ok, false, what);
    assert.deepEqual(c.missing, Object.keys(override), what);
  }
  // a stray `n/a` next to an unchecked question once voided the whole check
  const stray = checkPlan(Store.open(), planned({ 'Open Questions': '- [ ] which auth provider?\nn/a' }));
  assert.equal(stray.ok, false);
  assert.deepEqual(stray.openQuestions, ['which auth provider?']);
  for (const none of ['none', 'n/a', '_None._', 'No open questions']) {
    assert.equal(checkPlan(Store.open(), planned({ 'Open Questions': none })).ok, true, none);
  }
  assert.equal(checkPlan(Store.open(), planned({ 'Open Questions': '- [x] auth? — GitHub' })).ok, true);
});

test('plan finalize refuses junk without --force and logs the move out of planning like any status change', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const junk = planned({ Problem: '.' });
  const r = run(sb.dir, ['plan', 'finalize', junk.meta.id]);
  assert.equal(r.code, 1);
  assert.equal(reload(Store.open(), junk).meta.status, 'planning');

  const ok = planned();
  finalizePlan(Store.open(), ok);
  const log = logSection(reload(Store.open(), ok));
  assert.match(log, /@tester: status planning → todo\. Plan finalized — `context\/plan\.md`\.$/m);
  assert.doesNotMatch(log, /^### plan finalized/m, 'no heading inside the Log');

  const forced = planned({ Risks: 'TBD' });
  finalizePlan(Store.open(), forced, { force: true });
  assert.match(logSection(reload(Store.open(), forced)), /status planning → todo\. Plan finalized with --force over 1 gap\(s\): Risks/);
  assert.throws(() => finalizePlan(Store.open(), planned(), { nextStatus: 'nonsense' }), /unknown status/);
});

/* -------------------------------- criteria -------------------------------- */

test('spec --criteria that would drop criteria is refused; --replace-criteria drops them and names them', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Five criteria', criteria: ['one', 'two', 'three', 'four', 'five'] });
  setCriterion(Store.open(), reload(Store.open(), task), 2, true);

  const r = run(sb.dir, ['spec', task.meta.id, '--criteria', 'six']);
  assert.equal(r.code, 1);
  assert.match(r.err, /would replace the list and drop 5 of its 5: "one", "two", "three", "four", "five"/);
  assert.match(r.err, /--add-criteria/);
  assert.equal(criteriaList(reload(Store.open(), task)).length, 5, 'nothing changed');

  const keep = run(sb.dir, ['spec', task.meta.id, '--criteria', 'one', '--criteria', 'TWO', '--criteria', 'three', '--criteria', 'four', '--criteria', 'five', '--criteria', 'six']);
  assert.equal(keep.code, 0, keep.err);
  const after = criteriaList(reload(Store.open(), task));
  assert.deepEqual(after.map((c) => [c.text, c.checked]), [['one', false], ['TWO', true], ['three', false], ['four', false], ['five', false], ['six', false]], 'an unchanged criterion keeps its tick');
  assert.match(logSection(reload(Store.open(), task)), /criteria updated\.\n\s+criteria: added "six"/);

  const drop = run(sb.dir, ['spec', task.meta.id, '--criteria', 'two', '--replace-criteria']);
  assert.equal(drop.code, 0, drop.err);
  assert.deepEqual(criteriaList(reload(Store.open(), task)).map((c) => [c.text, c.checked]), [['two', true]]);
  assert.match(logSection(reload(Store.open(), task)), /criteria: removed "one", "three", "four", "five", "six"/);
});

test('spec --add-criteria appends, keeps every tick and drops the placeholder', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const blank = createTask(Store.open(), { title: 'No criteria yet' });
  assert.equal(run(sb.dir, ['spec', blank.meta.id, '--add-criteria', 'first']).code, 0);
  assert.deepEqual(criteriaList(reload(Store.open(), blank)).map((c) => c.text), ['first']);
  assert.doesNotMatch(reload(Store.open(), blank).body, /_TBD_\n/);

  const task = createTask(Store.open(), { title: 'Has criteria', criteria: ['a', 'b'] });
  setCriterion(Store.open(), reload(Store.open(), task), 1, true);
  const r = run(sb.dir, ['spec', task.meta.id, '--add-criteria', 'c', '--add-criteria', 'A']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(criteriaList(reload(Store.open(), task)).map((c) => [c.text, c.checked]), [['a', true], ['b', false], ['c', false]], 'a duplicate by text is not added twice');
  assert.match(logSection(reload(Store.open(), task)), /criteria: added "c"/);
  assert.equal(run(sb.dir, ['spec', task.meta.id, '--criteria', 'x', '--add-criteria', 'y']).code, 1, 'one or the other');
  assert.throws(() => updateSpec(Store.open(), reload(Store.open(), task), { criteria: ['z'] }), /would replace the list/, 'the core refuses too (MCP)');
});

/* ------------------------------- human gate ------------------------------- */

test('the human gate knows the agents that say so in their environment, and DOLLY_AGENT', () => {
  const markers = {
    DOLLY_AGENT: '1', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', GEMINI_CLI: '1', PI_CODING_AGENT: 'true',
    CODEX_SANDBOX: 'seatbelt', CODEX_THREAD_ID: 'x', CURSOR_AGENT: '1', OPENCODE_CLIENT: 'cli', CLINE_ACTIVE: 'true',
    AUGMENT_AGENT: '1', GOOSE_TERMINAL: '1', AI_AGENT: 'claude-code', AGENT: 'amp',
  };
  for (const [k, v] of Object.entries(markers)) {
    assert.match(notAHuman({ env: { [k]: v }, isTty: true }) ?? '', new RegExp(`inside an agent \\(${k} is set\\)`), k);
  }
  assert.equal(notAHuman({ env: { CURSOR_EXTENSION_HOST_ROLE: 'agent-exec' }, isTty: true }) !== null, true);
  // a person in an editor's terminal carries these too: never read as an agent
  for (const env of [{ CURSOR_TRACE_ID: 'x' }, { TERM_PROGRAM: 'vscode' }, { DOLLY_AGENT: '0' }, { CURSOR_EXTENSION_HOST_ROLE: 'user' }, {}]) {
    assert.equal(notAHuman({ env, isTty: true }), null, JSON.stringify(env));
  }
  assert.equal(agentMarker({ GEMINI_CLI: '1' }), 'GEMINI_CLI');
});

/* -------------------------------- rebuild --------------------------------- */

test('reindex --rebuild on a task still on steps.md drops only what the importer wrote, never a note citing the session', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  Store.open().init();
  const task = createTask(Store.open(), { title: 'Legacy import' });
  const seg = (i) => ({ index: i, uuid: `turn-${i}`, at: `2026-11-0${i}T10:00:00Z`, endedAt: `2026-11-0${i}T10:05:00Z`, prompt: `do ${i}`, assistantTexts: [`Did ${i}, a summary long enough to be one.`], workChain: [], files: [`src/i${i}.ts`], commands: [], tools: {}, sidechains: 0, thinking: [] });
  const tr = { sessionId: 'sess-1', title: 'T', file: 'f', cwd: sb.dir, branch: '', startedAt: '', endedAt: '', segments: [seg(1), seg(2)], skipped: 0, tools: {} };
  applyReindex(Store.open(), tr, { into: task.meta.id, allTurns: true });
  addStep(Store.open(), reload(Store.open(), task), { summary: 'note', detail: 'HAND-NOTE: as discussed in session sess-1 · turn turn-1' });
  // the store as a dolly before v10 left it: steps.md is the record
  fs.rmSync(stepLogFile(task.dir));
  assert.equal(stepEntries(task.dir).length, 3);

  const r = applyReindex(Store.open(), tr, { into: task.meta.id, allTurns: true, rebuild: true });
  assert.equal(r.rebuilt, 2, 'only the two imported steps');
  assert.match(fs.readFileSync(stepsFile(task.dir), 'utf8'), /HAND-NOTE/, 'the note survives');

  // and a note on another task never makes it the import target
  const other = createTask(Store.open(), { title: 'Cites it' });
  addStep(Store.open(), reload(Store.open(), other), { summary: 'n', detail: 'see session sess-2 · turn t' });
  const fresh = applyReindex(Store.open(), { ...tr, sessionId: 'sess-2' }, { allTurns: true });
  assert.equal(fresh.created, true);
  assert.notEqual(fresh.task.meta.id, other.meta.id);
});

/* ------------------------------ args & slash ------------------------------ */

test('-v and --version count only before the command: after it they are words', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  Store.open().init();
  const r = run(sb.dir, ['new', 'add', '-v', 'flag', 'support']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /add -v flag support → todo/);
  assert.equal(Store.open().loadTasks()[0].meta.title, 'add -v flag support');
  assert.match(run(sb.dir, ['-v']).out, /^\d+\.\d+\.\d+/);
  assert.match(run(sb.dir, ['--version', 'board']).out, /^\d+\.\d+\.\d+\n$/);
  const step = run(sb.dir, ['step', Store.open().loadTasks()[0].meta.id, '-m', '-v']);
  assert.equal(step.code, 0, step.err);
  assert.match(logSection(Store.open().loadTasks()[0]), /@tester: -v$/m);
});

test('-m, --note, --reason, --title, -q and -a read stdin on -, and only one flag may', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Piped' });
  assert.equal(run(sb.dir, ['step', task.meta.id, '-m', '-'], { input: 'FROM-STDIN summary' }).code, 0);
  assert.match(logSection(reload(Store.open(), task)), /FROM-STDIN summary/);
  assert.equal(run(sb.dir, ['status', task.meta.id, 'working', '--note', '-'], { input: 'NOTE-IN' }).code, 0);
  assert.match(logSection(reload(Store.open(), task)), /status todo → working\. NOTE-IN/);
  assert.equal(run(sb.dir, ['spec', task.meta.id, '--short', 's', '--reason', '-'], { input: 'WHY-IN' }).code, 0);
  assert.match(logSection(reload(Store.open(), task)), /short spec updated\. WHY-IN/);
  assert.equal(run(sb.dir, ['spec', task.meta.id, '--title', '-'], { input: 'Piped title' }).code, 0);
  assert.equal(reload(Store.open(), Store.open().loadTasks()[0]).meta.title, 'Piped title');

  const plan = startPlan(Store.open(), 'Asked', 'x');
  assert.equal(run(sb.dir, ['plan', 'qa', plan.meta.id, '-q', '-', '-a', 'GeoIP'], { input: 'Where from?' }).code, 0);
  assert.match(fs.readFileSync(path.join(plan.dir, 'context', 'plan.md'), 'utf8'), /\*\*Q \([^)]*\):\*\* Where from\?\n\n\*\*A:\*\* GeoIP/);

  const two = run(sb.dir, ['step', task.meta.id, '-m', '-', '--detail', '-'], { input: 'x' });
  assert.equal(two.code, 1);
  assert.match(two.err, /only one flag can read stdin/);
});

test('slash commands hand dolly a quoted ref, and never read a word of the request as one', () => {
  const dir = path.join(ROOT, 'commands');
  for (const f of fs.readdirSync(dir)) {
    const md = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.doesNotMatch(md, /\$1\b/, `${f}: $1 is the first word of the request, not a ref`);
    for (const line of md.split('\n').filter((l) => /^!`dolly (context|step|status|spec)/.test(l))) {
      assert.doesNotMatch(line, /[^"]\$ARGUMENTS/, `${f}: unquoted ref in ${line}`);
    }
    assert.doesNotMatch(md, /dolly (step|status) \$ARGUMENTS/, `${f}: a multi-word request is not a ref for a write`);
    // the installed copies are the same bytes
    for (const copy of [path.join(ROOT, '.claude', 'commands', 'dolly', f), path.join(ROOT, '.opencode', 'commands', `dolly-${f}`)]) {
      if (fs.existsSync(copy)) assert.equal(fs.readFileSync(copy, 'utf8'), md, copy);
    }
  }
});
