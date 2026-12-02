// recall on a store too big for a spread, a store it cannot read, and a
// transcript read line by line.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { forEachLine } from '../dist/core/fsx.js';
import { recall } from '../dist/core/recall.js';
import { Store } from '../dist/core/store.js';
import { addStep, createTask } from '../dist/core/task.js';
import { sandbox } from './helpers.mjs';

test('recall still finds a word when a store has more units than a spread can pass', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const store = Store.open();
  const task = createTask(store, { title: 'Huge notes' });
  // ~140k sections in one step body: past what `push(...units)` survives
  const body = Array.from({ length: 140_000 }, (_, i) => `### note ${i}\nfiller`).join('\n');
  addStep(store, task, { summary: 'wrote a lot', detail: `${body}\n\n### the needle\nzanzibar quokka` });
  const res = recall([Store.open()], 'quokka', { limit: 3 });
  assert.deepEqual(res.skipped, []);
  assert.ok(res.hits.some((h) => /quokka/.test(h.snippet)), 'the hit, not "0 matches"');
});

test('a store recall could not read is reported, never passed off as one with nothing in it', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const store = Store.open();
  createTask(store, { title: 'Readable' });
  const unreadable = Object.create(Store.prototype, {
    root: { value: '/nowhere/.dolly' },
    loadTasks: { value: () => { throw new RangeError('Maximum call stack size exceeded'); } },
  });
  const res = recall([Store.open(), unreadable], 'readable');
  assert.ok(res.hits.length > 0, 'the readable store still answers');
  assert.deepEqual(res.skipped, [{ root: '/nowhere/.dolly', reason: 'Maximum call stack size exceeded' }]);
});

test('a file is read line by line, multi-byte characters and a missing last newline included', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const file = path.join(sb.dir, 'lines.jsonl');
  // lines longer than the 1 MB read chunk, with a 3-byte character on the seam
  const long = `${'x'.repeat((1 << 20) - 1)}€${'y'.repeat(10)}`;
  fs.writeFileSync(file, `first\n${long}\n\nüñí\nlast`);
  const got = [];
  forEachLine(file, (l) => got.push(l));
  assert.deepEqual(got, ['first', long, '', 'üñí', 'last']);
  const none = [];
  forEachLine(path.join(sb.dir, 'missing'), (l) => none.push(l));
  assert.deepEqual(none, []);
});
