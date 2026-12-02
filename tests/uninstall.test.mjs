// run alone (`node --test tests/uninstall.test.mjs`) this file must still never touch the real home
import "./isolate.mjs";
// `dolly uninstall` takes back what install put outside the store — and
// nothing else: files are removed only when provably dolly's, shared files go
// back to their exact bytes, and task memory stays unless a person types it away.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

function ground(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-uninst-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  spawnSync('git', ['init', '-q', project]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, DOLLY_HOME: home, DOLLY_USER: 'tester', NO_COLOR: '1', DOLLY_NO_UPDATE_CHECK: '1' };
  delete env.DOLLY_DIR;
  const run = (args, extra = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: project, encoding: 'utf8', env: { ...env, ...extra } });
    return { out: `${r.stdout}${r.stderr}`, stdout: r.stdout, code: r.status };
  };
  return { root, home, project, run };
}

/** every file under `dir` with its bytes and mode */
function tree(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = `${(fs.statSync(p).mode & 0o777).toString(8)} ${fs.readFileSync(p, 'utf8')}`;
    }
  };
  walk(dir);
  return out;
}

const outside = (g) => ({ project: tree(g.project), home: Object.fromEntries(Object.entries(tree(g.home)).filter(([k]) => !k.startsWith('.dolly'))) });

test('install then uninstall leaves every shared file byte-for-byte as it was, and removes what dolly created', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.home, '.codex'));
  fs.mkdirSync(path.join(g.project, '.claude'));
  fs.writeFileSync(path.join(g.project, 'CLAUDE.md'), '# Repo\n\nbuild with make\n');
  fs.writeFileSync(path.join(g.project, '.claude', 'settings.json'), '{\n    "model": "opus"\n}\n');
  fs.writeFileSync(path.join(g.project, '.mcp.json'), '{"mcpServers":{"other":{"command":"x"}}}');
  fs.writeFileSync(path.join(g.home, '.codex', 'config.toml'), 'model = "o3"\n', { mode: 0o600 });
  fs.writeFileSync(path.join(g.home, '.claude.json'), '{"numStartups": 4}\n', { mode: 0o600 });
  const before = outside(g);

  g.run(['install', 'claude', 'codex', 'opencode', '--mcp']);
  g.run(['install', 'claude', 'codex', '--global', '--mcp']);
  assert.notDeepEqual(outside(g), before);

  const r = g.run(['uninstall', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(outside(g), before);
  assert.match(r.out, /still here[\s\S]*the dolly (command|checkout)/);
  // and again: nothing left to do, nothing changed
  const again = g.run(['uninstall', '--yes']);
  assert.match(again.out, /nothing of dolly's to remove here/);
  assert.deepEqual(outside(g), before);
});

test('a shared file you changed after install keeps your change; only dolly’s part comes out', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.project, '.claude'));
  fs.writeFileSync(path.join(g.project, 'CLAUDE.md'), '# Repo\n');
  g.run(['install', 'claude', '--mcp']);
  fs.appendFileSync(path.join(g.project, 'CLAUDE.md'), '\n## Later\n\nwritten after install\n');
  const settings = path.join(g.project, '.claude', 'settings.json');
  const cfg = JSON.parse(fs.readFileSync(settings, 'utf8'));
  cfg.permissions = { allow: ['Bash(ls)'] };
  fs.writeFileSync(settings, JSON.stringify(cfg, null, 2));

  const r = g.run(['uninstall', 'claude', '--local', '--yes']);
  assert.equal(r.code, 0, r.out);
  const md = fs.readFileSync(path.join(g.project, 'CLAUDE.md'), 'utf8');
  assert.match(md, /^# Repo\n/);
  assert.match(md, /written after install/);
  assert.doesNotMatch(md, /dolly:instructions/);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), { permissions: { allow: ['Bash(ls)'] } });
  assert.equal(fs.existsSync(path.join(g.project, '.mcp.json')), false, 'dolly created it; only dolly was in it');
  assert.equal(fs.existsSync(path.join(g.project, '.claude', 'skills', 'dolly')), false);
});

test('your own MCP entry is put back as it was, and your files in dolly’s directories stay', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.project, '.claude'));
  const mine = { command: '/opt/bin/dolly', args: ['old'], env: { A: '1' } };
  fs.writeFileSync(path.join(g.project, '.mcp.json'), JSON.stringify({ mcpServers: { dolly: mine } }));
  g.run(['install', 'claude', '--mcp']);
  const notes = path.join(g.project, '.claude', 'skills', 'dolly', 'team-notes.md');
  fs.writeFileSync(notes, 'ours\n');
  fs.appendFileSync(path.join(g.project, '.mcp.json'), '\n');
  const r = g.run(['uninstall', '--local', '--yes']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(g.project, '.mcp.json'), 'utf8')).mcpServers.dolly, mine);
  assert.equal(fs.readFileSync(notes, 'utf8'), 'ours\n');
  assert.equal(fs.existsSync(path.join(g.project, '.claude', 'skills', 'dolly', 'SKILL.md')), false);
  assert.match(r.out, /left +.*team-notes\.md — not written by dolly/);
});

test('one agent out: a file another installed agent still reads stays', (t) => {
  const g = ground(t);
  g.run(['install', 'codex', 'opencode']);
  const r = g.run(['uninstall', 'codex', '--yes']);
  assert.match(r.out, /kept +.*AGENTS\.md — also opencode's/);
  assert.match(fs.readFileSync(path.join(g.project, 'AGENTS.md'), 'utf8'), /dolly:instructions/);
  g.run(['uninstall', 'opencode', '--yes']);
  assert.equal(fs.existsSync(path.join(g.project, 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(g.project, '.opencode')), false, 'dolly made the directory, and it is empty again');
});

test('without a person at a terminal nothing is removed unless --yes says so; --dry-run never removes', (t) => {
  const g = ground(t);
  g.run(['install', 'claude']);
  const installed = tree(g.project);
  const dry = g.run(['uninstall', '--dry-run']);
  assert.equal(dry.code, 0);
  assert.match(dry.out, /would remove/);
  assert.deepEqual(tree(g.project), installed);
  const agent = g.run(['uninstall'], { DOLLY_AGENT: '1' });
  assert.equal(agent.code, 1);
  assert.match(agent.out, /nothing removed — running inside an agent.*--yes/s);
  assert.deepEqual(tree(g.project), installed);
});

test('--purge-store is refused without a person, whatever the flags, and the store stays', (t) => {
  const g = ground(t);
  g.run(['init', '--yes']);
  g.run(['new', 'Keep me']);
  const r = g.run(['uninstall', '--purge-store', '--yes'], { DOLLY_AGENT: '1' });
  assert.equal(r.code, 1);
  assert.match(r.out, /a person confirms it at a terminal/);
  assert.match(g.run(['board']).out, /Keep me/);
});

test('uninstall works on a store dolly cannot read, and leaves it alone', (t) => {
  const g = ground(t);
  g.run(['init', '--yes', '--agents', 'claude']);
  fs.writeFileSync(path.join(g.project, '.dolly', 'config.json'), '{"version": 99, ');
  const store = tree(path.join(g.project, '.dolly'));
  const r = g.run(['uninstall', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.existsSync(path.join(g.project, '.claude', 'skills', 'dolly')), false);
  assert.deepEqual(tree(path.join(g.project, '.dolly')), store);
  assert.match(r.out, /task memory: .*\.dolly — kept/);
});

test('an install made before the manifest (dolly 1.0) is recognised by its bytes', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.project, '.claude'));
  g.run(['install', 'claude', '--mcp']);
  fs.rmSync(path.join(g.home, '.dolly', 'install'), { recursive: true });
  // a teammate's own command in dolly's folder, and a hand-edited skill
  fs.writeFileSync(path.join(g.project, '.claude', 'commands', 'dolly', 'mine.md'), 'mine\n');
  fs.appendFileSync(path.join(g.project, '.claude', 'skills', 'dolly-planning', 'SKILL.md'), '\nedited\n');
  const r = g.run(['uninstall', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.existsSync(path.join(g.project, '.claude', 'commands', 'dolly', 'board.md')), false);
  assert.equal(fs.existsSync(path.join(g.project, '.claude', 'skills', 'dolly', 'SKILL.md')), false);
  assert.ok(fs.existsSync(path.join(g.project, '.claude', 'commands', 'dolly', 'mine.md')));
  assert.ok(fs.existsSync(path.join(g.project, '.claude', 'skills', 'dolly-planning', 'SKILL.md')), 'edited: not provably dolly’s');
  assert.equal(fs.existsSync(path.join(g.project, 'CLAUDE.md')), false, 'nothing but dolly’s block was in it');
  const settings = JSON.parse(fs.readFileSync(path.join(g.project, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(settings, {}, 'dolly’s exact hook commands came out');
  assert.equal(fs.existsSync(path.join(g.project, '.mcp.json')), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(g.project, '.mcp.json'), 'utf8')), { mcpServers: {} });
});

test('every agent, both scopes: install then uninstall leaves both trees exactly as they were, directories too', (t) => {
  const g = ground(t);
  for (const d of ['.claude', '.codex', '.cursor', '.codeium', '.gemini', '.config/opencode', '.zcode', '.pi/agent']) fs.mkdirSync(path.join(g.home, d), { recursive: true });
  fs.writeFileSync(path.join(g.project, 'AGENTS.md'), '# agents\n');
  const listing = (dir) => {
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (['.git', '.dolly'].includes(e.name) && d === dir) continue;
        const p = path.join(d, e.name);
        out.push(`${path.relative(dir, p)}${e.isDirectory() ? '/' : ` ${fs.readFileSync(p, 'utf8').length}`}`);
        if (e.isDirectory()) walk(p);
      }
    };
    walk(dir);
    return out.sort();
  };
  const before = [listing(g.project), listing(g.home)];
  const all = ['claude', 'codex', 'cursor', 'windsurf', 'copilot', 'gemini', 'opencode', 'zcode', 'pi', 'agents'];
  assert.equal(g.run(['install', ...all, '--mcp']).code, 0);
  assert.equal(g.run(['install', ...all, '--global', '--mcp']).code, 0);
  const r = g.run(['uninstall', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /^ {2}(left|kept) /m, r.out);
  assert.deepEqual([listing(g.project), listing(g.home)], before);
});
