// Attaching a conversation when nothing exports its id: pi, opencode and the
// long-lived MCP server. Session start records the conversation under its
// harness process; a dolly process attaches it only when that same harness is
// one of its ancestors — never a guess between conversations.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Store } from '../dist/core/store.js';
import { createTask, logSection, reload } from '../dist/core/task.js';
import { sandbox } from './helpers.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

/** env as a harness that exports nothing would give its agent's commands */
function bareEnv(sb) {
  const env = { ...process.env, DOLLY_DIR: sb.store, DOLLY_USER: 'tester', DOLLY_NO_UPDATE_CHECK: '1' };
  for (const k of ['DOLLY_SESSION_ID', 'DOLLIE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID']) delete env[k];
  return env;
}

/**
 * Run `steps` from one harness process: a node script that spawns each dolly
 * command itself, the way pi and opencode run hooks and their agents' shells.
 * A step is [args, stdin].
 */
function harness(sb, steps) {
  const script = path.join(sb.dir, `harness-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(
    script,
    `import { execFileSync, spawn } from 'node:child_process';
const out = [];
for (const [args, input] of ${JSON.stringify(steps)}) {
  out.push(execFileSync(process.execPath, [${JSON.stringify(CLI)}, ...args], { input, encoding: 'utf8' }));
}
process.stdout.write(JSON.stringify(out));
`,
  );
  return JSON.parse(execFileSync(process.execPath, [script], { cwd: sb.dir, encoding: 'utf8', env: bareEnv(sb) }));
}

const start = (session, claude = false) => [['hook', 'session-start', '--raw'], JSON.stringify(claude ? { session_id: session, hook_event_name: 'SessionStart' } : { session_id: session })];

function setup(t, titles) {
  const sb = sandbox();
  t.after(sb.cleanup);
  // each test its own harness records, like each machine
  const prevHome = process.env.DOLLY_HOME;
  process.env.DOLLY_HOME = path.join(sb.dir, 'home');
  fs.mkdirSync(process.env.DOLLY_HOME);
  t.after(() => (process.env.DOLLY_HOME = prevHome));
  const store = Store.open();
  return { sb, tasks: titles.map((title) => createTask(store, { title })) };
}

test('a pi-style harness: the status move attaches its conversation, and its turn is logged there', (t) => {
  const { sb, tasks } = setup(t, ['Parser', 'Other']);
  const [task] = tasks;
  const turn = { session: 'pi-sess-1', turn: 't1', turnStartMs: Date.now() + 2000, text: 'Rewrote the tokenizer.', tools: ['write'], files: ['src/tok.ts'] };
  harness(sb, [start('pi-sess-1'), [['status', task.meta.id, 'working'], ''], [['hook', 'stop', '--from-stdin'], JSON.stringify(turn)]]);
  const after = reload(Store.open(), task);
  assert.deepEqual(after.meta.sessions, ['pi-sess-1']);
  assert.match(logSection(after), /Rewrote the tokenizer/);
  assert.deepEqual(reload(Store.open(), tasks[1]).meta.sessions, []);
});

test("another harness's command never attaches this one's conversation", async (t) => {
  const { sb, tasks } = setup(t, ['Mine']);
  // the first harness records its conversation and stays running
  const script = path.join(sb.dir, 'first-harness.mjs');
  fs.writeFileSync(
    script,
    `import { execFileSync, spawn } from 'node:child_process';
execFileSync(process.execPath, [${JSON.stringify(CLI)}, 'hook', 'session-start'], { input: '{"session_id":"first-sess-1"}', encoding: 'utf8' });
process.stdout.write('ready\\n');
setTimeout(() => {}, 60_000);
`,
  );
  const first = spawn(process.execPath, [script], { cwd: sb.dir, env: bareEnv(sb), stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => first.kill('SIGKILL'));
  await new Promise((resolve) => first.stdout.on('data', resolve));
  // a second harness, started beside it from the same parent, with no session start of its own
  harness(sb, [[['status', tasks[0].meta.id, 'working'], '']]);
  assert.deepEqual(reload(Store.open(), tasks[0]).meta.sessions, []);
  assert.ok(fs.existsSync(path.join(process.env.DOLLY_HOME, '.dolly', 'harness-sessions.json')), 'the session was recorded');
});

test('one harness running two conversations at once attaches neither', (t) => {
  const { sb, tasks } = setup(t, ['Ambiguous']);
  harness(sb, [start('two-sess-a'), start('two-sess-b'), [['status', tasks[0].meta.id, 'working'], '']]);
  assert.deepEqual(reload(Store.open(), tasks[0]).meta.sessions, []);
});

test('a harness that runs one conversation at a time attaches its newest one', (t) => {
  const { sb, tasks } = setup(t, ['After clear']);
  harness(sb, [start('old-session-1', true), start('new-session-1', true), [['status', tasks[0].meta.id, 'working'], '']]);
  assert.deepEqual(reload(Store.open(), tasks[0]).meta.sessions, ['new-session-1']);
});

test('the MCP server takes its harness conversation over the stale one in its env', (t) => {
  const { sb, tasks } = setup(t, ['Via MCP']);
  const call = (id, name, args) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const init = JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  const script = path.join(sb.dir, 'mcp-harness.mjs');
  fs.writeFileSync(
    script,
    `import { execFileSync, spawn } from 'node:child_process';
execFileSync(process.execPath, [${JSON.stringify(CLI)}, 'hook', 'session-start'], { input: ${JSON.stringify(JSON.stringify({ session_id: 'fresh-session-1', hook_event_name: 'SessionStart' }))}, encoding: 'utf8' });
// the server was started under the session before a /clear
execFileSync(process.execPath, [${JSON.stringify(CLI)}, 'mcp'], { input: ${JSON.stringify(`${init}\n${call(1, 'dolly_status_set', { ref: tasks[0].meta.id, status: 'working' })}\n`)}, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'stale-session-1' } });
`,
  );
  execFileSync(process.execPath, [script], { cwd: sb.dir, encoding: 'utf8', env: bareEnv(sb) });
  assert.deepEqual(reload(Store.open(), tasks[0]).meta.sessions, ['fresh-session-1']);
});
