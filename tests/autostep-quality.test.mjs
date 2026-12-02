// An auto-logged step keeps the request that opened its turn, whatever was
// folded in front of it, and its summary is the agent's wrap-up even when
// that starts in bold or with a number.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../dist/core/store.js';
import { logSection, stepEntries } from '../dist/core/task.js';
import { proseOf } from '../dist/core/transcript.js';
import { applyReindex, selectSegments } from '../dist/reindex.js';
import { sandbox } from './helpers.mjs';

const seg = (index, uuid, prompt, extra = {}) => ({
  index,
  uuid,
  at: `2026-11-20T10:0${index}:00Z`,
  endedAt: `2026-11-20T10:0${index}:30Z`,
  prompt,
  files: [],
  commands: [],
  tools: {},
  assistantTexts: [],
  workChain: [],
  thinking: [],
  sidechains: 0,
  ...extra,
});

function transcript(segments) {
  return { sessionId: 'sess-quality-1', file: '/x.jsonl', cwd: '/p', branch: '', title: 'Quality', slug: '', startedAt: '', endedAt: '', segments, tools: {}, skipped: 0 };
}

test('proseOf keeps a sentence that starts in bold or with a number, and drops list and heading scaffolding', () => {
  assert.equal(proseOf('**Done.** Fixed the filter.\n- a bullet\n## Heading'), 'Done. Fixed the filter.');
  assert.equal(proseOf('3 tests were failing; all pass now.\n1. step one'), '3 tests were failing; all pass now.');
  assert.equal(proseOf('> quoted\n| a | b |\n![img](x)\n---\nPlain.'), 'Plain.');
});

test('a long clarification folded in front of a turn never pushes its request out of the step', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  Store.open().init();
  const clarification = `CLARIFY ${'and one more thing about the old behaviour, '.repeat(60)}`;
  const tr = transcript([
    seg(1, 'u1', clarification),
    seg(2, 'u2', 'REAL-REQUEST: make the device filter case-insensitive', {
      files: ['src/filters.ts'],
      assistantTexts: ['Now testing this:', '**Done.** Made the device filter case-insensitive and added a test for mixed case.'],
      workChain: ['Edit src/filters.ts'],
    }),
  ]);
  const [merged] = selectSegments(tr, {});
  assert.equal(merged.own, 'REAL-REQUEST: make the device filter case-insensitive');
  assert.deepEqual(merged.carried, [clarification]);
  assert.match(merged.prompt, /CLARIFY[\s\S]*REAL-REQUEST/, 'the joined prompt is still there for readers of it');

  const { task } = applyReindex(Store.open(), tr, { title: 'Quality' });
  const body = stepEntries(task.dir)[0].text;
  const request = body.slice(body.indexOf('## Request that opened the turn'));
  assert.match(request, /^## Request that opened the turn \(verbatim\)\n\nREAL-REQUEST: make the device filter case-insensitive$/m, 'the request first, whole');
  assert.match(request, /Earlier in the conversation, with no work between:/);
  assert.ok(request.length < 1500, `${request.length} bytes: the clarification is clipped, not the request`);
  assert.match(logSection(task), /Done\. Made the device filter case-insensitive/, 'the bold wrap-up is the summary, not the lead-in');
});
