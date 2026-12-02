// Dream material is capped in bytes and keeps the agents' own notes first;
// Lessons are read whole and not re-added reworded; a future --through is
// refused and an old one no longer blocks; the header's time is local.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { dayMaterial, futureDreams, lastDayDream, listDreams, localClock, saveDream, sectionBullets } from '../dist/core/dream.js';
import { readProject, setProjectSection } from '../dist/core/project.js';
import { Store } from '../dist/core/store.js';
import { addStep, createTask, reload } from '../dist/core/task.js';
import { sandbox } from './helpers.mjs';

function box(t) {
  const sb = sandbox();
  t.after(sb.cleanup);
  process.env.DOLLY_TRANSCRIPT_DIR = path.join(sb.dir, 'claude-transcripts');
  process.env.DOLLY_OPENCODE_DIR = path.join(sb.dir, 'opencode');
  return sb;
}

test('the material cap is bytes, and an agent note outranks commits and auto-logged turns', (t) => {
  box(t);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-dream-repo-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  for (let i = 0; i < 30; i++) {
    fs.writeFileSync(path.join(dir, 'f.txt'), String(i));
    git('add', '.');
    git('commit', '-q', '-m', `COMMIT-${i} ${'a commit subject that goes on '.repeat(5)}`);
  }
  const store = new Store({ root: path.join(dir, '.dolly'), project: dir, kind: 'repo' });
  store.init();
  const task = createTask(store, { title: 'Busy day' });
  addStep(store, reload(store, task), { summary: 'wrote it up', detail: `### Decisions\nAGENT-NOTE ${'é'.repeat(500)}` });
  addStep(store, reload(store, task), { summary: 'auto', detail: `AUTO-BODY ${'trace '.repeat(80)}`, source: 'session s · turn u' });

  const whole = dayMaterial(store);
  assert.match(whole.text, /COMMIT-29/);
  const cap = Buffer.byteLength(whole.text) - 1500;
  const m = dayMaterial(store, { cap });
  assert.ok(Buffer.byteLength(m.text) <= cap, `${Buffer.byteLength(m.text)} > ${cap}: counted in chars, the é made it longer`);
  assert.match(m.text, /AGENT-NOTE/);
  assert.doesNotMatch(m.text, /COMMIT-0 /, 'the commit list went before the note');
  assert.match(m.text, /## Commits\n\n_left out to fit_/);
  assert.match(m.text, /Cut to [\d.]+KB \(\d+ bytes\), oldest first: 1 commit list\./);
  // a smaller piece still fits where a bigger one did not
  assert.match(m.text, /AUTO-BODY/);

  // too tight even for a task's events: one line still names the task
  for (let i = 0; i < 12; i++) addStep(store, reload(store, task), { summary: `EVENT-${i} ${'what happened then '.repeat(10)}` });
  const bare = Buffer.byteLength(dayMaterial(store, { cap: 1 }).text);
  const tiny = dayMaterial(store, { cap: bare + 150 });
  assert.ok(Buffer.byteLength(tiny.text) <= bare + 150);
  assert.doesNotMatch(tiny.text, /EVENT-11/);
  assert.match(tiny.text, new RegExp(`### ${task.meta.id} · Busy day \\(todo\\)\\n\\n_\\d+ event\\(s\\) left out to fit — \`dolly context ${task.meta.id}\`\\._`));
});

test('Lessons are read whole: wrapped, numbered, under an H1; a reworded one is not added twice', (t) => {
  box(t);
  const prose = [
    '# Lessons',
    '- Run the suite under a throwaway home — tests',
    '  leaked into ~/.dolly once.',
    '1. Log before a risky refactor.',
    '',
    '# Proposed brief edits',
    '- Invariants: add one writer',
  ].join('\n');
  assert.deepEqual(sectionBullets(prose, /^lessons?\b/i), ['Run the suite under a throwaway home — tests leaked into ~/.dolly once.', 'Log before a risky refactor.']);

  const store = Store.open();
  store.init();
  setProjectSection(store, 'Lessons', '- Run the tests under a throwaway HOME: tests leaked into ~/.dolly once.');
  const r = saveDream(store, prose, { through: new Date().toISOString() });
  assert.deepEqual(r.lessons, ['Log before a risky refactor.'], 'the reworded duplicate is not appended');
  assert.equal(r.lessonsTotal, 2);
  assert.equal(readProject(store).match(/throwaway/gi).length, 1);
});

test('a brief whose Lessons ran long asks the dream to propose merging them', (t) => {
  box(t);
  const store = Store.open();
  store.init();
  setProjectSection(store, 'Lessons', Array.from({ length: 22 }, (_, i) => `- Lesson ${i}.`).join('\n'));
  assert.match(dayMaterial(store).text, /The brief's Lessons has 22 bullets, over 20: .*propose merging or retiring old ones/);
});

test('a --through in the future is refused, and one saved before that check no longer blocks', (t) => {
  box(t);
  const store = Store.open();
  store.init();
  const now = Date.now();
  const future = new Date(now + 3 * 86_400_000).toISOString();
  assert.throws(() => saveDream(store, '### What happened\n- x', { through: future }), /--through .* is in the future/);

  // what an older dolly let through: saved as if from the future
  saveDream(store, '### What happened\n- from the future', { through: future, now: now + 4 * 86_400_000 });
  assert.equal(listDreams(store).length, 1);
  assert.equal(lastDayDream(store, now), null, 'skipped when planning the next window');
  assert.equal(futureDreams(store, now).length, 1);
  const r = saveDream(store, '### What happened\n- today', { through: new Date(now).toISOString(), now });
  assert.ok(r.file, 'a dream for now is saved, not refused as "already covered"');
});

test("the block header's time is the local time of its local day, with the offset", (t) => {
  box(t);
  const store = Store.open();
  store.init();
  const through = '2026-11-20T23:30:00Z';
  const r = saveDream(store, '### What happened\n- late', { through, now: Date.parse(through) });
  const text = fs.readFileSync(r.file, 'utf8');
  const clock = localClock(Date.parse(through));
  assert.match(clock, /^\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  assert.match(text, new RegExp(`^## Dream · ${r.period} ${clock.replace('+', '\\+')} · @tester$`, 'm'));
  assert.equal(new Date(`${r.period}T${clock.slice(0, 5)}:00${clock.slice(5)}`).getTime(), Date.parse(through), 'date, time and offset name the instant');
});
