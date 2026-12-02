// `dolly context` fits a budget by default and says what it left out and
// where it is whole; the brief's newest bullets are the ones kept; one
// section of the brief is one command away; a hub is a file most tasks touch.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { projectDigest, setProjectSection } from '../dist/core/project.js';
import { relatedToTask } from '../dist/core/related.js';
import { CONTEXT_BUDGET, renderContext } from '../dist/core/render.js';
import { Store } from '../dist/core/store.js';
import { addStep, createTask, reload } from '../dist/core/task.js';
import { sandbox } from './helpers.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
const run = (cwd, args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

/** a task whose spec and step notes are far past any budget */
function bigTask() {
  const store = Store.open();
  const sections = Array.from({ length: 12 }, (_, i) => `## Part ${i}\n\n${`SPEC-${i} ${'words in the spec '.repeat(150)}`}`).join('\n\n');
  const task = createTask(store, { title: 'Huge', specShort: 'Short spec.', specFull: `# Huge\n\n${sections}` });
  for (let i = 0; i < 5; i++) {
    addStep(Store.open(), reload(Store.open(), task), { summary: `step ${i} done`, detail: `## Notes ${i}\n\nBODY-${i} ${'a long handoff note. '.repeat(400)}` });
  }
  return reload(Store.open(), task);
}

test('the default context stays under its budget and names what it cut and where it is whole', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = bigTask();
  const out = run(sb.dir, ['context', task.meta.id]).stdout;
  assert.ok(Buffer.byteLength(out) <= CONTEXT_BUDGET + 200, `${Buffer.byteLength(out)} bytes`);
  assert.match(out, /SPEC-0 /, 'the spec starts at its top');
  assert.match(out, /_Cut to fit the context budget — \d+ more sections?: .*Part 11.* Whole: `[^`]*context\/spec\.md`\._/);
  assert.match(out, /BODY-4 /, 'the newest step body is there');
  assert.doesNotMatch(out, /BODY-2 /, 'older ones give way first');
  assert.match(out, new RegExp(`left out to stay under 20KB — \`dolly context ${task.meta.id} -n 3\``));
  // asked for on purpose: whole
  const full = run(sb.dir, ['context', task.meta.id, '-n', '3']).stdout;
  assert.ok(Buffer.byteLength(full) > 40_000);
  for (const s of ['SPEC-11 ', 'BODY-2 ', 'BODY-4 ']) assert.match(full, new RegExp(s));
  assert.doesNotMatch(full, /Cut to fit/);
  assert.match(run(sb.dir, ['context', task.meta.id, '--full']).stdout, /BODY-0 /);
});

test('the full spec sits under its section heading, not beside it', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const store = Store.open();
  const task = createTask(store, { title: 'Nested', specShort: 'S.', specFull: '# Nested\n\n## Problem\n\nP.' });
  const ctx = renderContext(reload(Store.open(), task), { store: Store.open() });
  assert.match(ctx, /^## Spec \(full, current\)\n\n### Nested\n\n#### Problem$/m);
});

test('a clipped brief section keeps its newest bullets and points at the whole section', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const store = Store.open();
  store.init();
  const bullets = Array.from({ length: 12 }, (_, i) => `- **INV-${i}.** ${'must stay true '.repeat(12)}`).join('\n');
  setProjectSection(store, 'Invariants', bullets);
  const digest = projectDigest(Store.open(), { sections: ['Invariants'], maxPerSection: 1500 });
  assert.match(digest, /INV-11\./, 'the newest invariant is kept');
  assert.doesNotMatch(digest, /INV-0\./, 'the oldest gives way');
  assert.match(digest, /_\d+ older bullets not shown — `dolly project Invariants`\._/);

  const one = run(sb.dir, ['project', 'invariants']);
  assert.equal(one.status, 0, one.stderr);
  assert.match(one.stdout, /^### Invariants$/m);
  for (const i of [0, 11]) assert.match(one.stdout, new RegExp(`INV-${i}\\.`));
  assert.match(run(sb.dir, ['project', 'show', 'Invariants']).stdout, /INV-0\./);
  const bad = run(sb.dir, ['project', 'Nope']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /no section "Nope" in the brief — .*Invariants/);
});

test('a full context carries a mature brief’s Invariants whole (up to ~4KB), other sections at 1.5KB, and still fits the budget', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const store = Store.open();
  store.init();
  // this repo's own brief: 13 Invariants, ~3.7KB — at 1500 bytes only the newest 4 showed
  const inv = Array.from({ length: 13 }, (_, i) => `- **INV-${i}.** ${'a rule a change must not break '.repeat(8)}`).join('\n');
  setProjectSection(store, 'Invariants', inv);
  setProjectSection(store, 'Conventions', Array.from({ length: 13 }, (_, i) => `- CONV-${i}: ${'how code is written here '.repeat(8)}`).join('\n'));
  const task = createTask(Store.open(), { title: 'Reads the rules' });
  const ctx = renderContext(reload(Store.open(), task), { store: Store.open(), budget: CONTEXT_BUDGET });
  for (let i = 0; i < 13; i++) assert.match(ctx, new RegExp(`INV-${i}\\.`), `invariant ${i}`);
  assert.doesNotMatch(ctx, /older bullets not shown — `dolly project Invariants`/);
  assert.match(ctx, /older bullets not shown — `dolly project Conventions`/, 'the rest keep their cap');

  // past ~4KB the oldest give way, and the cut says where the rest is
  setProjectSection(Store.open(), 'Invariants', `${inv}\n${Array.from({ length: 8 }, (_, i) => `- **NEW-${i}.** ${'one more rule '.repeat(20)}`).join('\n')}`);
  const cut = renderContext(reload(Store.open(), task), { store: Store.open(), budget: CONTEXT_BUDGET });
  assert.match(cut, /NEW-7\./);
  assert.doesNotMatch(cut, /INV-0\./);
  assert.match(cut, /_\d+ older bullets not shown — `dolly project Invariants`\._/);
  assert.ok(Buffer.byteLength(cut) <= CONTEXT_BUDGET + 200, `${Buffer.byteLength(cut)} bytes`);
});

test('a file a few related tasks share is a lead, not a hub', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const mk = (title, files) => {
    const task = createTask(Store.open(), { title });
    addStep(Store.open(), reload(Store.open(), task), { summary: `${title} work`, files });
    return task;
  };
  // 3 of 10 tasks touch recall.ts: 30%, which a 25% threshold called a hub
  for (let i = 0; i < 7; i++) mk(`Other ${i}`, [`src/other${i}.ts`]);
  const a = mk('Recall A', ['src/recall.ts']);
  mk('Recall B', ['src/recall.ts']);
  const me = mk('Recall C', ['src/recall.ts']);
  const related = relatedToTask(Store.open(), reload(Store.open(), me));
  assert.ok(related.some((r) => r.task.meta.id === a.meta.id), related.map((r) => r.task.meta.title).join(', '));
});
