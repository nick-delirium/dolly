// The MCP server finds the store from the client's roots, not only its own
// cwd, and speaks each protocol revision it negotiates — batches included.
// Driven over a live pipe: a roots/list request is only answerable after the
// server has sent it.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { ageTask, daysAgo } from './helpers.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

/** a home, and projects under it; the server never sees DOLLY_DIR */
function ground(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-roots-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const env = { ...process.env, HOME: home, DOLLY_HOME: home, DOLLY_USER: 'tester', NO_COLOR: '1', DOLLY_NO_UPDATE_CHECK: '1' };
  delete env.DOLLY_DIR;
  delete env.DOLLY_SESSION_ID;
  delete env.CLAUDE_CODE_SESSION_ID;
  const cli = (cwd, args) => spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8' });
  const project = (name, title) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    spawnSync('git', ['init', '-q', dir]);
    if (title) {
      cli(dir, ['init', '--yes', '--no-agents']);
      cli(dir, ['new', title]);
    }
    return dir;
  };
  return { root, home, env, cli, project };
}

/** a server on a pipe: send messages, await the ones that match */
function server(t, cwd, env) {
  const p = spawn(process.execPath, [CLI, 'mcp'], { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => p.kill());
  let buf = '';
  const got = [];
  const waiters = [];
  p.stdout.on('data', (d) => {
    buf += d;
    for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      got.push(JSON.parse(line));
      for (const w of [...waiters]) w();
    }
  });
  const next = (pred, ms = 5000) =>
    new Promise((resolve, reject) => {
      const look = () => {
        const i = got.findIndex(pred);
        if (i === -1) return false;
        waiters.splice(waiters.indexOf(look), 1);
        clearTimeout(timer);
        resolve(got.splice(i, 1)[0]);
        return true;
      };
      const timer = setTimeout(() => reject(new Error(`no reply matching ${pred}; got ${JSON.stringify(got)}`)), ms);
      waiters.push(look);
      look();
    });
  const send = (m) => p.stdin.write(`${typeof m === 'string' ? m : JSON.stringify(m)}\n`);
  const close = () =>
    new Promise((resolve) => {
      p.on('close', () => resolve(got));
      p.stdin.end();
    });
  return { send, next, close, got };
}

/** private stores under a home (the project index beside them is not one) */
const stores = (home) => {
  try {
    return fs.readdirSync(path.join(home, '.dolly', 'projects')).filter((f) => f !== 'index.json');
  } catch {
    return [];
  }
};

const call = (id, name, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const textOf = (m) => m.result.content[0].text;

/** initialize as a client with roots, and answer the roots/list that follows */
async function withRoots(s, dirs, version = '2025-06-18') {
  s.send({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: version, capabilities: { roots: { listChanged: true } } } });
  await s.next((m) => m.id === 'init');
  s.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const ask = await s.next((m) => m.method === 'roots/list');
  return () => s.send({ jsonrpc: '2.0', id: ask.id, result: { roots: dirs.map((d) => ({ uri: pathToFileURL(d).href, name: path.basename(d) })) } });
}

test('a server started in $HOME works on the store of the client’s root, and waits for the roots first', async (t) => {
  const g = ground(t);
  const app = g.project('app', 'Root task');
  const s = server(t, g.home, g.env);
  const answer = await withRoots(s, [app]);
  // asked before the roots arrived: it must wait for them, not read $HOME
  s.send(call(2, 'dolly_board'));
  answer();
  const board = await s.next((m) => m.id === 2);
  assert.match(textOf(board), /Root task/);
  s.send(call(3, 'dolly_task_new', { title: 'From MCP' }));
  assert.match(textOf(await s.next((m) => m.id === 3)), /created \S+ "From MCP"/);
  await s.close();
  assert.deepEqual(stores(g.home), [], 'no store created under the home');
  assert.match(g.cli(app, ['board']).stdout, /From MCP/);
});

test('without roots, a write from a directory that is not a project is refused, never a store made up', async (t) => {
  const g = ground(t);
  const s = server(t, g.home, g.env);
  s.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
  await s.next((m) => m.id === 1);
  s.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  s.send(call(2, 'dolly_task_new', { title: 'Nowhere' }));
  const r = await s.next((m) => m.id === 2);
  assert.equal(r.result.isError, true);
  assert.match(textOf(r), /not inside a project.*pass project/is);
  const got = await s.close();
  assert.ok(!got.some((m) => m.method === 'roots/list'), 'a client without the capability is never asked');
  assert.deepEqual(stores(g.home), []);
});

test('several roots with a store each: the call must say which, and project picks one', async (t) => {
  const g = ground(t);
  const a = g.project('a', 'Task in A');
  const b = g.project('b', 'Task in B');
  const s = server(t, g.root, g.env);
  (await withRoots(s, [a, b]))();
  s.send(call(2, 'dolly_board'));
  const amb = await s.next((m) => m.id === 2);
  assert.equal(amb.result.isError, true);
  assert.match(textOf(amb), /2 of them have a dolly store .*pass project/);
  s.send(call(3, 'dolly_board', { project: b }));
  assert.match(textOf(await s.next((m) => m.id === 3)), /Task in B/);
  s.send(call(4, 'dolly_board', { project: 'a' }));
  assert.match(textOf(await s.next((m) => m.id === 4)), /Task in A/, 'a root may be named');
  s.send(call(5, 'dolly_board', { project: 'relative/dir' }));
  assert.match(textOf(await s.next((m) => m.id === 5)), /project must be an absolute directory/);
  await s.close();
});

test('several roots, one with a store: that one; roots/list_changed is asked again', async (t) => {
  const g = ground(t);
  const docs = g.project('docs');
  const app = g.project('app', 'The app task');
  const other = g.project('other', 'Other task');
  const s = server(t, g.root, g.env);
  (await withRoots(s, [docs, app]))();
  s.send(call(2, 'dolly_board'));
  assert.match(textOf(await s.next((m) => m.id === 2)), /The app task/);
  s.send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
  const again = await s.next((m) => m.method === 'roots/list');
  s.send(call(3, 'dolly_board'));
  s.send({ jsonrpc: '2.0', id: again.id, result: { roots: [{ uri: pathToFileURL(other).href }] } });
  assert.match(textOf(await s.next((m) => m.id === 3)), /Other task/);
  await s.close();
});

test('a client that never answers roots/list costs one wait, then the cwd is used', async (t) => {
  const g = ground(t);
  const app = g.project('app', 'Cwd task');
  const s = server(t, app, g.env);
  s.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { roots: {} } } });
  await s.next((m) => m.id === 1);
  s.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await s.next((m) => m.method === 'roots/list');
  s.send(call(2, 'dolly_board'));
  assert.match(textOf(await s.next((m) => m.id === 2, 8000)), /Cwd task/);
  await s.close();
});

test('version negotiation: 2025-11-25 is spoken, server/discover is unknown, a response is never answered', async (t) => {
  const g = ground(t);
  const s = server(t, g.root, g.env);
  s.send({ jsonrpc: '2.0', id: 0, method: 'server/discover' });
  assert.equal((await s.next((m) => m.id === 0)).error.code, -32601, 'a modern client falls back to initialize on this');
  s.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } });
  assert.equal((await s.next((m) => m.id === 1)).result.protocolVersion, '2025-11-25');
  s.send({ jsonrpc: '2.0', id: 99, result: { anything: true } });
  s.send({ jsonrpc: '2.0', id: 98, error: { code: 1, message: 'x' } });
  s.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
  await s.next((m) => m.id === 2);
  const got = await s.close();
  assert.ok(!got.some((m) => m.id === 99 || m.id === 98), JSON.stringify(got));
});

test('batches: answered as one array in 2025-03-26, refused as a whole after it', async (t) => {
  const g = ground(t);
  const old = server(t, g.root, g.env);
  old.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  await old.next((m) => m.id === 1);
  old.send([
    { jsonrpc: '2.0', id: 2, method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 3, method: 'no/such' },
    { jsonrpc: '2.0', id: 4, method: 'initialize', params: {} },
  ]);
  const batch = await old.next((m) => Array.isArray(m));
  assert.deepEqual(batch.map((r) => r.id), [2, 3, 4], 'the notification gets nothing');
  assert.deepEqual(batch[0].result, {});
  assert.equal(batch[1].error.code, -32601);
  assert.match(batch[2].error.message, /initialize must not be part of a JSON-RPC batch/);
  old.send([]);
  assert.equal((await old.next((m) => !Array.isArray(m) && m.id === null)).error.code, -32600);
  await old.close();

  const now = server(t, g.root, g.env);
  now.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  await now.next((m) => m.id === 1);
  now.send([{ jsonrpc: '2.0', id: 2, method: 'ping' }]);
  const refused = await now.next((m) => m.id === null);
  assert.equal(refused.error.code, -32600);
  assert.match(refused.error.message, /not part of MCP 2025-06-18/);
  await now.close();
});

test('the board names the same active task as context: this user’s, not the newest teammate’s', async (t) => {
  const g = ground(t);
  const app = g.project('app');
  g.cli(app, ['init', '--yes', '--no-agents']);
  const mine = JSON.parse(g.cli(app, ['new', 'Mine', '--status', 'working', '--json']).stdout);
  // a day older than the teammate's: recency alone picks theirs
  ageTask(path.join(app, '.dolly', 'tasks', fs.readdirSync(path.join(app, '.dolly', 'tasks'))[0]), daysAgo(1));
  const env = { ...g.env, DOLLY_USER: 'teammate' };
  spawnSync(process.execPath, [CLI, 'new', 'Theirs', '--status', 'working'], { cwd: app, env });
  const s = server(t, app, g.env);
  s.send(call(1, 'dolly_board'));
  s.send(call(2, 'dolly_context', { brief: true }));
  const board = textOf(await s.next((m) => m.id === 1));
  const ctx = textOf(await s.next((m) => m.id === 2));
  assert.match(board, new RegExp(`active task: ${mine.id} `));
  assert.match(ctx, new RegExp(`^# ${mine.id} · Mine`));
  assert.equal(JSON.parse(g.cli(app, ['board', '--json']).stdout).current, mine.id, 'the CLI board agrees');
  await s.close();
});

test('tool text names only tools that exist', async (t) => {
  const g = ground(t);
  const s = server(t, g.root, g.env);
  s.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  s.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const init = await s.next((m) => m.id === 1);
  const tools = (await s.next((m) => m.id === 2)).result.tools;
  await s.close();
  const names = new Set(tools.map((x) => x.name));
  const said = `${init.result.instructions} ${JSON.stringify(tools)} ${fs.readFileSync(path.join(path.dirname(CLI), 'mcp.js'), 'utf8')}`;
  for (const m of said.matchAll(/\bdolly_[a-z_]+/g)) assert.ok(names.has(m[0]), `${m[0]} is not a tool`);
  assert.ok(tools.every((x) => x.inputSchema.properties.project), 'every tool takes project');
});
