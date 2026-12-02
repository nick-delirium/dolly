// Every reader of step bodies reads steps.jsonl, the record — not steps.md,
// which is only its rendering: context, recall, why, compact, dream material,
// reindex and review all work with the rendering gone, and recall's
// `path:line` lands on the line once it is rendered again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { planCompaction, rollupMaterial } from '../dist/core/compact.js';
import { dayMaterial } from '../dist/core/dream.js';
import { recall, why } from '../dist/core/recall.js';
import { filesOfTask } from '../dist/core/related.js';
import { renderContext, renderWhy } from '../dist/core/render.js';
import { readStepRecords, stepLogFile } from '../dist/core/steplog.js';
import { Store } from '../dist/core/store.js';
import { addStep, createTask, logSection, reload, setStatus, stepEntries, stepsFile } from '../dist/core/task.js';
import { maybeAutoMigrate } from '../dist/migrate.js';
import { applyReindex, importedTurns } from '../dist/reindex.js';
import { runReview } from '../dist/review.js';
import { sandbox } from './helpers.mjs';

function stepped(n = 6) {
  const task = createTask(Store.open(), { title: 'Read from the record' });
  for (let i = 1; i <= n; i++) {
    addStep(Store.open(), reload(Store.open(), task), {
      summary: `step ${i}`,
      files: [`src/r${i}.ts`],
      detail: `## Decision ${i}\n\nRECORD-BODY-${i}: kept in steps.jsonl.`,
    });
  }
  return reload(Store.open(), task);
}

test('with steps.md gone, context, recall, why, compact, dream and review read the record', async (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  Store.open().init();
  const task = stepped();
  setStatus(Store.open(), reload(Store.open(), task), 'validating', 'check it');
  fs.rmSync(stepsFile(task.dir));
  const s = Store.open();
  const fresh = reload(s, task);

  const ctx = renderContext(fresh, { store: s, steps: 0 });
  for (let i = 1; i <= 6; i++) assert.match(ctx, new RegExp(`RECORD-BODY-${i}:`));

  const hit = recall([s], 'RECORD-BODY-4').hits.find((h) => h.kind === 'step');
  assert.ok(hit, 'recall searches the record');
  assert.equal(hit.file, stepsFile(task.dir), 'and points into the rendering');

  const w = why(s, 'src/r3.ts');
  assert.equal(w.touched.length, 1);
  assert.match(renderWhy(w), /steps\.md#0003-tester~[0-9a-z]{4}/);
  assert.deepEqual(filesOfTask(fresh), ['src/r1.ts', 'src/r2.ts', 'src/r3.ts', 'src/r4.ts', 'src/r5.ts', 'src/r6.ts']);

  assert.match(rollupMaterial(planCompaction(fresh)), /RECORD-BODY-1:/);
  assert.match(dayMaterial(s, { since: '1d' }).text, /RECORD-BODY-6:/);

  const out = [];
  const term = { raw: false, columns: 100, text: () => out.join(''), write: (x) => out.push(x), key: async () => ({ name: 'q' }), line: async () => '4', close() {} };
  await runReview({ term, open: () => Store.open() });
  assert.match(out.join(''), /files: src\/r1\.ts, src\/r2\.ts/, 'review lists files from the record');

  // the next command renders it again, and recall's line is that line
  maybeAutoMigrate(Store.open());
  assert.match(fs.readFileSync(hit.file, 'utf8').split('\n')[hit.line - 1], /RECORD-BODY-4/);
});

test('reindex --rebuild supersedes imported bodies in the record; nothing is deleted, notes are never matched', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  Store.open().init();
  const task = createTask(Store.open(), { title: 'Imported' });
  const seg = (i) => ({ index: i, uuid: `turn-${i}`, at: `2026-11-0${i}T10:00:00Z`, endedAt: `2026-11-0${i}T10:05:00Z`, prompt: `do ${i}`, assistantTexts: [`Did ${i}, a summary long enough to be one.`], workChain: [], files: [`src/i${i}.ts`], commands: [], tools: {}, sidechains: 0, thinking: [] });
  const tr = { sessionId: 'sess-1', title: 'T', file: 'f', cwd: sb.dir, branch: '', startedAt: '', endedAt: '', segments: [seg(1), seg(2)], skipped: 0, tools: {} };
  applyReindex(Store.open(), tr, { into: task.meta.id, allTurns: true });
  // a person's note that merely names the session
  addStep(Store.open(), reload(Store.open(), task), { summary: 'note', detail: 'HAND-NOTE about session sess-1 · turn turn-1' });
  const turns = importedTurns(reload(Store.open(), task));
  assert.ok(turns.has('turn-1') && turns.has('turn-2'), 'imported turns read from the record');

  const r = applyReindex(Store.open(), tr, { into: task.meta.id, allTurns: true, rebuild: true });
  assert.equal(r.rebuilt, 2, 'only the two imported steps');
  assert.equal(r.imported, 2);
  const live = stepEntries(task.dir);
  assert.equal(live.filter((e) => e.source?.startsWith('session sess-1 ')).length, 2, 'the re-imports');
  assert.ok(live.some((e) => /HAND-NOTE/.test(e.text)), 'the note stays');
  const md = fs.readFileSync(stepsFile(task.dir), 'utf8');
  const recs = readStepRecords(task.dir).records.filter((x) => x.kind === 'step' && x.source?.startsWith('session sess-1'));
  assert.equal(recs.length, 4, 'the superseded bodies are still in steps.jsonl');
  assert.ok(readStepRecords(task.dir).records.some((x) => x.kind === 'drop' && x.ids.length === 2));
  assert.equal(md.split('Did 1, a summary').length - 1, 1, 'and rendered only once');
  assert.equal((logSection(reload(Store.open(), task)).match(/full: _superseded by a later re-import_/g) ?? []).length, 2);
  assert.ok(fs.existsSync(stepLogFile(task.dir)));
});
