// `dolly install` edits files the user owns. Regressions from the 2026-09-29
// review: configs wiped, links replaced, hooks and user sections deleted.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { OLD_MEMO } from './helpers.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

/** a throwaway project and HOME, so nothing touches the real user config */
function ground(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-inst-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = (args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], {
      cwd: project,
      encoding: 'utf8',
      env: { ...process.env, HOME: home, DOLLY_HOME: home, DOLLY_DIR: path.join(project, '.dolly'), DOLLY_USER: 'tester', NO_COLOR: '1' },
    });
    return { out: `${r.stdout}${r.stderr}`, code: r.status };
  };
  return { home, project, run, read: (p) => fs.readFileSync(path.join(project, p), 'utf8') };
}

test('a config that does not parse is skipped with a note, never wiped', (t) => {
  const g = ground(t);
  const jsonc = '{\n  // my model\n  "model": "x",\n}\n';
  fs.writeFileSync(path.join(g.project, 'opencode.json'), jsonc);
  fs.mkdirSync(path.join(g.project, '.claude'));
  const trailing = '{"permissions": {"allow": ["Bash(ls)"]},}\n';
  fs.writeFileSync(path.join(g.project, '.claude', 'settings.json'), trailing);

  const r = g.run(['install', 'opencode', 'claude', '--mcp']);
  assert.equal(r.code, 0, r.out);
  assert.equal(g.read('opencode.json'), jsonc);
  assert.equal(g.read('.claude/settings.json'), trailing);
  assert.match(r.out, /skipped .*opencode\.json — .*comments.*Add mcp\.dolly by hand/);
  assert.match(r.out, /skipped .*settings\.json/);
});

test('a user MCP entry keeps its own command and env', (t) => {
  const g = ground(t);
  const mine = { mcpServers: { dolly: { command: '/opt/bin/dolly', args: ['old'], env: { A: '1' } }, other: {} } };
  fs.writeFileSync(path.join(g.project, '.mcp.json'), JSON.stringify(mine));
  fs.mkdirSync(path.join(g.project, '.claude'));
  g.run(['install', 'claude', '--mcp']);
  const after = JSON.parse(g.read('.mcp.json'));
  assert.deepEqual(after.mcpServers.dolly, { command: '/opt/bin/dolly', args: ['mcp'], env: { A: '1' } });
  assert.ok(after.mcpServers.other);
  assert.match(g.run(['install', 'claude', '--mcp']).out, /up-to-date .*\.mcp\.json/);
});

// Was: "install prunes commands the package stopped shipping, and only those",
// which deleted any file under commands/dolly/ and any dolly-*.md it did not
// ship — the user's own included. Now only bytes dolly provably wrote go.
test('install removes a command dolly stopped shipping, and leaves files that are not provably its own', (t) => {
  const g = ground(t);
  const cmds = path.join(g.project, '.claude', 'commands', 'dolly');
  fs.mkdirSync(cmds, { recursive: true });
  fs.writeFileSync(path.join(cmds, 'memo.md'), OLD_MEMO);
  fs.writeFileSync(path.join(cmds, 'housekeep.md'), 'dolly housekeep\n');
  const oc = path.join(g.project, '.opencode', 'commands');
  fs.mkdirSync(oc, { recursive: true });
  fs.writeFileSync(path.join(oc, 'dolly-memo.md'), OLD_MEMO);
  fs.writeFileSync(path.join(oc, 'dolly-housekeep.md'), 'x');
  fs.writeFileSync(path.join(oc, 'mine.md'), 'user command');
  const r = g.run(['install', 'claude', 'opencode']);
  assert.equal(fs.existsSync(path.join(cmds, 'memo.md')), false, 'dolly 1.0 shipped these exact bytes');
  assert.equal(fs.existsSync(path.join(oc, 'dolly-memo.md')), false);
  assert.ok(fs.existsSync(path.join(cmds, 'step.md')));
  assert.equal(fs.readFileSync(path.join(cmds, 'housekeep.md'), 'utf8'), 'dolly housekeep\n', 'not dolly’s bytes: left');
  assert.equal(fs.readFileSync(path.join(oc, 'dolly-housekeep.md'), 'utf8'), 'x', 'a dolly- name is not proof');
  assert.ok(fs.existsSync(path.join(oc, 'mine.md')), 'the user’s own command stays');
  assert.match(r.out, /left housekeep\.md \(not dolly's/);
  assert.match(r.out, /left .*dolly-housekeep\.md — not written by dolly/);
  assert.match(g.run(['install', 'claude']).out, /up-to-date .*skills\/dolly\b/);
});

test('shipped commands use arguments every harness substitutes', () => {
  const dir = path.resolve(path.dirname(CLI), '..', 'commands');
  for (const f of fs.readdirSync(dir)) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, f), 'utf8'), /\$\{(ARGUMENTS|\d+):-/, f);
  }
});

test('an orphan start marker is refused, not "repaired" over user sections', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.project, '.claude'));
  const broken = '# Repo\n\n<!-- dolly:instructions -->\nold block\n\n## Build\n\nnpm run build\n';
  fs.writeFileSync(path.join(g.project, 'CLAUDE.md'), broken);
  const r = g.run(['install', 'claude']);
  assert.equal(r.code, 0);
  assert.match(r.out, /skipped .*CLAUDE\.md — .*no matching/);
  assert.equal(g.read('CLAUDE.md'), broken);
  assert.ok(fs.existsSync(path.join(g.project, '.claude', 'skills', 'dolly', 'SKILL.md')), 'the rest installed');
});

test('install writes through a symlinked CLAUDE.md', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.project, '.claude'));
  fs.writeFileSync(path.join(g.project, 'AGENTS.md'), '# Shared\n');
  fs.symlinkSync('AGENTS.md', path.join(g.project, 'CLAUDE.md'));
  g.run(['install', 'claude']);
  assert.ok(fs.lstatSync(path.join(g.project, 'CLAUDE.md')).isSymbolicLink());
  assert.match(g.read('AGENTS.md'), /dolly:instructions/);
});

test('legacy cleanup removes only the old binary’s hooks', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.project, '.claude'));
  const settings = {
    hooks: {
      PostToolUse: [{ hooks: [{ type: 'command', command: 'cd /work/dollie && npm run lint' }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'dollie hook stop' }, { type: 'command', command: 'say done' }] }],
    },
  };
  fs.writeFileSync(path.join(g.project, '.claude', 'settings.json'), JSON.stringify(settings));
  g.run(['install', 'claude']);
  const after = JSON.parse(g.read('.claude/settings.json'));
  assert.equal(after.hooks.PostToolUse[0].hooks[0].command, 'cd /work/dollie && npm run lint');
  const stop = after.hooks.Stop.flatMap((grp) => grp.hooks.map((h) => h.command));
  assert.ok(stop.includes('say done'), 'the neighbouring hook survives');
  assert.ok(!stop.includes('dollie hook stop'));
  assert.ok(stop.some((c) => /command -v dolly .*dolly hook stop \|\| true/.test(c)), stop.join(' | '));
});

test('bare hook commands are upgraded to the guarded form, once', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.project, '.claude'));
  fs.writeFileSync(
    path.join(g.project, '.claude', 'settings.json'),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'dolly hook session-start' }] }] } }),
  );
  g.run(['install', 'claude']);
  g.run(['install', 'claude']);
  const after = JSON.parse(g.read('.claude/settings.json'));
  const all = after.hooks.SessionStart.flatMap((grp) => grp.hooks.map((h) => h.command));
  assert.deepEqual(all, ['command -v dolly >/dev/null 2>&1 && dolly hook session-start || true']);
});

test('codex: an existing [mcp_servers.dolly] is not defined twice; a local install leaves ~/.codex alone', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.home, '.codex'));
  const toml = '[mcp_servers.dolly]\ncommand = "/usr/local/bin/dolly"\nargs = ["mcp"]\n';
  fs.writeFileSync(path.join(g.home, '.codex', 'config.toml'), toml);
  g.run(['install', 'codex', '--global', '--mcp']);
  assert.equal(fs.readFileSync(path.join(g.home, '.codex', 'config.toml'), 'utf8'), toml);
  fs.rmSync(path.join(g.home, '.codex', 'config.toml'));
  const local = g.run(['install', 'codex', '--mcp']);
  assert.match(local.out, /skipped MCP — codex reads it from ~\/\.codex\/config\.toml only/);
  assert.equal(fs.existsSync(path.join(g.home, '.codex', 'config.toml')), false);
});

test('--global writes user-level files, or says a target is project-only', (t) => {
  const g = ground(t);
  const r = g.run(['install', 'gemini', 'copilot', 'pi', 'agents', '--global']);
  assert.ok(fs.existsSync(path.join(g.home, '.gemini', 'GEMINI.md')));
  assert.ok(fs.existsSync(path.join(g.home, '.pi', 'agent', 'AGENTS.md')), 'pi reads its global AGENTS.md');
  assert.equal(fs.existsSync(path.join(g.home, '.pi', 'agent', 'SYSTEM.md')), false, 'SYSTEM.md replaces pi’s prompt');
  assert.equal(fs.existsSync(path.join(g.project, 'GEMINI.md')), false);
  assert.equal(fs.existsSync(path.join(g.project, '.github')), false);
  assert.equal(fs.existsSync(path.join(g.project, 'AGENTS.md')), false);
  assert.match(r.out, /project-only/);
});

test('a .github/ directory alone does not mean Copilot', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.project, '.github', 'workflows'), { recursive: true });
  g.run(['init', '--yes']);
  assert.equal(fs.existsSync(path.join(g.project, '.github', 'copilot-instructions.md')), false);
});

/* ------------------------- post-1.0 review: install ------------------------- */

const mode = (f) => fs.statSync(f).mode & 0o777;

test('a config kept 0600 stays 0600, and a config dolly creates in your home starts 0600', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.home, '.codex'));
  fs.writeFileSync(path.join(g.home, '.claude.json'), '{"oauth": "secret-ish"}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(g.home, '.codex', 'config.toml'), 'model = "o3"\n', { mode: 0o600 });
  const r = g.run(['install', 'claude', 'codex', '--global', '--mcp']);
  assert.equal(r.code, 0, r.out);
  assert.equal(mode(path.join(g.home, '.claude.json')), 0o600);
  assert.equal(mode(path.join(g.home, '.codex', 'config.toml')), 0o600);
  assert.equal(mode(path.join(g.home, '.claude', 'settings.json')), 0o600, 'new, under the home');
  assert.match(fs.readFileSync(path.join(g.home, '.claude.json'), 'utf8'), /"oauth": "secret-ish"/);
});

test('your own files inside dolly’s skill and command directories survive an install', (t) => {
  const g = ground(t);
  const notes = path.join(g.project, '.claude', 'skills', 'dolly', 'references', 'team-notes.md');
  const check = path.join(g.project, '.claude', 'skills', 'dolly-planning', 'checklist.md');
  const mine = path.join(g.project, '.claude', 'commands', 'dolly', 'mine.md');
  for (const f of [notes, check, mine]) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, `mine: ${path.basename(f)}\n`);
  }
  const r = g.run(['install', 'claude']);
  for (const f of [notes, check, mine]) assert.equal(fs.readFileSync(f, 'utf8'), `mine: ${path.basename(f)}\n`);
  assert.match(r.out, /left references\/team-notes\.md \(not dolly's/);
  assert.ok(fs.existsSync(path.join(g.project, '.claude', 'skills', 'dolly', 'SKILL.md')));
});

test('a file dolly wrote and you edited is backed up before it is replaced; one it stopped shipping goes', (t) => {
  const g = ground(t);
  g.run(['install', 'claude']);
  const skill = path.join(g.project, '.claude', 'skills', 'dolly', 'SKILL.md');
  const shipped = fs.readFileSync(skill, 'utf8');
  fs.writeFileSync(skill, `${shipped}\nMY ADDITION\n`);
  // a file the manifest says dolly wrote, which this dolly no longer ships
  const gone = path.join(g.project, '.claude', 'skills', 'dolly', 'old.md');
  fs.writeFileSync(gone, 'old shipped file\n');
  const mf = path.join(g.home, '.dolly', 'install', 'manifest.json');
  const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
  m.files[gone] = { ...m.files[skill], hash: crypto.createHash('sha256').update('old shipped file\n').digest('hex') };
  fs.writeFileSync(mf, JSON.stringify(m));

  const r = g.run(['install', 'claude']);
  assert.equal(fs.readFileSync(skill, 'utf8'), shipped, 'dolly’s path, dolly’s content');
  assert.equal(fs.existsSync(gone), false);
  assert.match(r.out, /removed old\.md/);
  assert.match(r.out, /edited by hand before \(kept in the install backups\)/);
  const backups = path.join(g.home, '.dolly', 'install', 'backups');
  const kept = fs.readdirSync(backups).map((d) => path.join(backups, d, skill));
  assert.ok(kept.some((f) => fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('MY ADDITION')), 'the edit is in the backups');
});

test('codex: dolly is never defined twice, whatever the spelling; a lost end marker is not "up to date"', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.home, '.codex'));
  const file = path.join(g.home, '.codex', 'config.toml');
  for (const toml of [
    '[mcp_servers."dolly"]\ncommand = "/opt/dolly"\n',
    "[ mcp_servers . 'dolly' ]\ncommand = \"x\"\n",
    'mcp_servers = { dolly = { command = "dolly", args = ["mcp"] } }\n',
    'mcp_servers.dolly.command = "dolly"\n',
    '[mcp_servers]\ndolly = { command = "dolly" }\n',
    '[mcp_servers.dolly.env]\nA = "1"\n',
    '# dolly:start\n[mcp_servers.dolly]\ncommand = "dolly"\nargs = ["mcp"]\n\n[other]\nx = 1\n',
  ]) {
    fs.writeFileSync(file, toml);
    const r = g.run(['install', 'codex', '--global', '--mcp']);
    assert.equal(fs.readFileSync(file, 'utf8'), toml, toml);
    assert.match(r.out, /skipped .*config\.toml — /, toml);
  }
  // a table that merely mentions dolly, in a string or another table, is not a definition
  const ok = 'model = "o3"\nnote = """\n[mcp_servers.dolly]\n"""\n\n[profiles.dolly]\nx = 1\n';
  fs.writeFileSync(file, ok);
  g.run(['install', 'codex', '--global', '--mcp']);
  const once = fs.readFileSync(file, 'utf8');
  assert.ok(once.startsWith(ok) && once.endsWith('# dolly:start\n[mcp_servers.dolly]\ncommand = "dolly"\nargs = ["mcp"]\n# dolly:end\n'), once);
  assert.match(g.run(['install', 'codex', '--global', '--mcp']).out, /up-to-date .*config\.toml/);
});

test('settings.json is edited in place: your indentation, key order and other hooks keep their bytes', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.project, '.claude'));
  const before = '{\n    "permissions": {"allow": ["Bash(ls)"]},\n    "hooks": {\n        "Stop": [{"hooks": [{"type": "command", "command": "say done"}]}]\n    },\n    "model": "opus"\n}\n';
  fs.writeFileSync(path.join(g.project, '.claude', 'settings.json'), before);
  g.run(['install', 'claude']);
  const after = g.read('.claude/settings.json');
  assert.ok(after.startsWith('{\n    "permissions": {"allow": ["Bash(ls)"]},\n    "hooks": {\n        "Stop": [{"hooks": [{"type": "command", "command": "say done"}]}, '), after);
  assert.ok(after.endsWith('\n    },\n    "model": "opus"\n}\n'), after);
  assert.match(after, /\n        "SessionStart": \[\n            \{\n                "hooks": \[/);
});

test('a committed install.scope "global" does not send a bare install into your home', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.project, '.dolly'), { recursive: true });
  fs.writeFileSync(path.join(g.project, '.dolly', 'config.json'), JSON.stringify({ version: 10, install: { scope: 'global', mcp: true, hooks: true } }));
  fs.mkdirSync(path.join(g.project, '.claude'));
  const r = g.run(['install', 'claude']);
  assert.match(r.out, /scope: local/);
  assert.match(r.out, /asks for install\.scope "global" — ignored/);
  assert.equal(fs.existsSync(path.join(g.home, '.claude')), false, 'nothing written into the home');
  assert.ok(fs.existsSync(path.join(g.project, 'CLAUDE.md')));
  const init = g.run(['init', '--yes']);
  assert.match(init.out, /agent instructions: local/);
  assert.equal(fs.existsSync(path.join(g.home, '.claude')), false);
  // the person's own choice is honoured
  g.run(['config', 'set', 'install.scope', 'global']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(g.project, '.dolly', 'local.json'), 'utf8')).install.scope, 'global');
  assert.match(g.run(['install', 'claude', '--dry-run']).out, /scope: global/);
});

test('the instruction block carries the version that wrote it, and an older dolly never downgrades a newer one', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.project, '.claude'));
  g.run(['install', 'claude']);
  const version = JSON.parse(fs.readFileSync(path.resolve(path.dirname(CLI), '..', 'package.json'), 'utf8')).version;
  assert.match(g.read('CLAUDE.md'), new RegExp(`<!-- dolly:instructions -->\\n<!-- dolly ${version.replace(/\./g, '\\.')} -->\\n## dolly`));
  const newer = '# R\n\n<!-- dolly:instructions -->\n<!-- dolly 99.0.0 -->\n## dolly from the future\n<!-- /dolly:instructions -->\n';
  fs.writeFileSync(path.join(g.project, 'CLAUDE.md'), newer);
  const r = g.run(['install', 'claude']);
  assert.equal(g.read('CLAUDE.md'), newer);
  assert.match(r.out, /written by dolly 99\.0\.0, newer than this one/);
});

test('make uninstall removes the package dolly is published as', () => {
  const root = path.resolve(path.dirname(CLI), '..');
  const name = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name;
  const make = fs.readFileSync(path.join(root, 'Makefile'), 'utf8');
  assert.match(make, new RegExp(`npm uninstall -g ${name.replace(/[/@]/g, '\\$&')}\\s*$`, 'm'));
  assert.doesNotMatch(make, /npm uninstall -g dolly\b/);
});
