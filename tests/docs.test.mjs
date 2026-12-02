// run alone (`node --test tests/docs.test.mjs`) this file must still never touch the real home
import "./isolate.mjs";
// What ships twice must not drift, and what the README says about the CLI and
// the MCP server must be what they are. The README once said 15 MCP tools
// (there were 13), named two that did not exist, and quoted a test count that
// had been wrong for months — so the facts are checked here, and a count of
// tests is not allowed in it at all.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

function cli(args, input) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-docs-'));
  try {
    const env = { ...process.env, NO_COLOR: '1', DOLLY_NO_UPDATE_CHECK: '1', DOLLY_DIR: path.join(cwd, '.dolly') };
    return spawnSync(process.execPath, [CLI, ...args], { cwd, input, encoding: 'utf8', env }).stdout;
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

/** every file under `dir`, relative path → bytes */
function tree(dir) {
  const out = new Map();
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) walk(r);
      else out.set(r.split(path.sep).join('/'), fs.readFileSync(path.join(dir, r)));
    }
  };
  walk('');
  return out;
}

function sameTree(a, b) {
  const x = tree(path.join(ROOT, a));
  const y = tree(path.join(ROOT, b));
  assert.deepEqual([...y.keys()].sort(), [...x.keys()].sort(), `${b} has the files ${a} has`);
  for (const [rel, bytes] of x) assert.ok(bytes.equals(y.get(rel)), `${b}/${rel} differs from ${a}/${rel}`);
}

test('the shipped skills, commands and opencode plugin and the repo’s own copies are byte-identical', () => {
  for (const copy of ['.claude/skills', '.opencode/skills']) {
    for (const name of ['dolly', 'dolly-planning']) sameTree(`skills/${name}`, `${copy}/${name}`);
  }
  sameTree('commands', '.claude/commands/dolly');
  // opencode runs `!`cmd`` itself, so its commands are the same bytes under a dolly- prefix
  const shipped = fs.readdirSync(path.join(ROOT, 'commands')).sort();
  const opencode = fs.readdirSync(path.join(ROOT, '.opencode', 'commands')).sort();
  assert.deepEqual(opencode, shipped.map((f) => `dolly-${f}`));
  for (const f of shipped) {
    assert.ok(fs.readFileSync(path.join(ROOT, 'commands', f)).equals(fs.readFileSync(path.join(ROOT, '.opencode', 'commands', `dolly-${f}`))), f);
  }
  assert.ok(fs.readFileSync(path.join(ROOT, 'plugins', 'opencode.js')).equals(fs.readFileSync(path.join(ROOT, '.opencode', 'plugins', 'dolly.js'))));
});

test('README names exactly the MCP tools the server lists, and counts them right', () => {
  const out = cli(['mcp'], `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
  const tools = JSON.parse(out).result.tools.map((t) => t.name).sort();
  const section = README.slice(README.indexOf('## MCP tools'), README.indexOf('\n## ', README.indexOf('## MCP tools') + 1));
  assert.ok(section.length > 20, 'README has an MCP tools section');
  assert.deepEqual([...new Set(section.match(/\bdolly_[a-z_]+/g))].sort(), tools);
  const anywhere = [...new Set(README.match(/\bdolly_[a-z_]+\b/g))].filter((n) => !tools.includes(n));
  assert.deepEqual(anywhere, [], 'no tool name that does not exist, anywhere in the README');
  for (const m of README.matchAll(/\b(\d+) (?:MCP )?tool(?: schema)?s\b/g)) assert.equal(Number(m[1]), tools.length, m[0]);
});

/** command → the --flags its lines name, from a usage listing */
function usage(text, startsAt) {
  const out = new Map();
  let cur = null;
  for (const line of text.split('\n')) {
    const m = startsAt.exec(line);
    // a heading or a paragraph of prose at the margin ends the command above it
    if (!m && /^\S/.test(line)) cur = null;
    if (m) {
      cur = m[1];
      if (!out.has(cur)) out.set(cur, new Set());
      // `mcp | hook … | statusline` is three commands on one line
      if (cur === 'mcp') for (const x of line.matchAll(/\| ([a-z]+)\b/g)) out.set(x[1], new Set());
    }
    if (!cur) continue;
    for (const f of line.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)) if (!['json', 'help'].includes(f[1])) out.get(cur).add(f[1]);
  }
  return out;
}

test('README’s command list is `dolly help`’s: the same commands, each with the same flags', () => {
  const help = cli(['help']);
  const fromHelp = usage(help.slice(help.indexOf('READ'), help.indexOf('REFS')), /^ {2}([a-z][a-z-]*)\b/);
  const block = /## Commands\n\n```\n([\s\S]*?)```/.exec(README)?.[1];
  assert.ok(block, 'README has a ## Commands block');
  const fromReadme = usage(block, /^([a-z][a-z-]*)\b/);
  assert.deepEqual([...fromReadme.keys()].sort(), [...fromHelp.keys()].sort());
  for (const [cmd, flags] of fromHelp) {
    assert.deepEqual([...fromReadme.get(cmd)].sort(), [...flags].sort(), `flags of ${cmd}`);
  }
});

test('README quotes no test count — it was wrong for months', () => {
  assert.doesNotMatch(README, /\b\d+ tests\b/);
});
