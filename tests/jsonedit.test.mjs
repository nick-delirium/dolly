// run alone (`node --test tests/jsonedit.test.mjs`) this file must still never touch the real home
import "./isolate.mjs";
// Editing a JSON config the user owns changes only what has to change.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { patchJsonText } from '../dist/core/jsonedit.js';

const patch = (text, fn) => {
  const v = JSON.parse(text);
  fn(v);
  const out = patchJsonText(text, v);
  assert.deepEqual(JSON.parse(out), v, 'the result holds exactly the new value');
  return out;
};

test('adding a key keeps every other byte, in the file’s own indentation', () => {
  const src = '{\n    "theme": "dark",\n    "n": 1.50,\n    "big": 12345678901234567890\n}\n';
  const out = patch(src, (v) => (v.mcpServers = { dolly: { command: 'dolly', args: ['mcp'] } }));
  assert.equal(
    out,
    '{\n    "theme": "dark",\n    "n": 1.50,\n    "big": 12345678901234567890,\n    "mcpServers": {\n        "dolly": {\n            "command": "dolly",\n            "args": [\n                "mcp"\n            ]\n        }\n    }\n}\n',
  );
});

test('a one-line file stays one line', () => {
  assert.equal(patch('{"a":1}', (v) => (v.b = [2])), '{"a":1, "b":[2]}');
});

test('removing a member takes its separator with it, first, middle or last', () => {
  const src = '{\n  "a": 1,\n  "b": {"x": true},\n  "c": 3\n}';
  assert.equal(patch(src, (v) => delete v.a), '{\n  "b": {"x": true},\n  "c": 3\n}');
  assert.equal(patch(src, (v) => delete v.b), '{\n  "a": 1,\n  "c": 3\n}');
  assert.equal(patch(src, (v) => delete v.c), '{\n  "a": 1,\n  "b": {"x": true}\n}');
  assert.equal(patch('{ "only": 1 }', (v) => delete v.only), '{}');
});

test('a nested change rewrites that value only', () => {
  const src = '{\n\t"hooks": {\n\t\t"Stop": [ {"hooks": [{"command": "say hi"}]} ]\n\t},\n\t"x": "keep   spacing"\n}\n';
  const out = patch(src, (v) => v.hooks.Stop.push({ hooks: [{ type: 'command', command: 'dolly hook stop' }] }));
  assert.equal(
    out,
    '{\n\t"hooks": {\n\t\t"Stop": [ {"hooks": [{"command": "say hi"}]}, {"hooks":[{"type":"command","command":"dolly hook stop"}]} ]\n\t},\n\t"x": "keep   spacing"\n}\n',
    'an array written on one line keeps the new item on it',
  );
});

test('an array item removed from the middle, and one changed beside it', () => {
  const src = '[\n  {"id": 1},\n  {"id": 2},\n  {"id": 3, "tag": "t"}\n]';
  assert.equal(patch(src, (v) => v.splice(1, 1)), '[\n  {"id": 1},\n  {"id": 3, "tag": "t"}\n]');
  assert.equal(
    patch(src, (v) => {
      v.splice(0, 1);
      v[1].tag = 'u';
    }),
    '[\n  {"id": 2},\n  {"id": 3, "tag": "u"}\n]',
  );
});

test('a duplicate key edits the occurrence JSON.parse reads, and strings with braces are not structure', () => {
  const src = '{"a": 1, "s": "}{,", "a": 2}';
  assert.equal(patch(src, (v) => (v.a = 5)), '{"a": 1, "s": "}{,", "a": 5}');
});

test('an empty object grows over lines when the file does', () => {
  assert.equal(patch('{}\n', (v) => (v.k = 1)), '{\n  "k": 1\n}\n');
  assert.equal(patch('{\n  "m": {}\n}', (v) => (v.m.d = { c: 'x' })), '{\n  "m": {\n    "d": {\n      "c": "x"\n    }\n  }\n}');
});
