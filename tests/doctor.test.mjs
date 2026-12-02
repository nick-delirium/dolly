// `dolly doctor` reads everything and changes nothing; `--fix` repairs only
// what is safe and reversible, saying what before it does it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { OLD_MEMO } from './helpers.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

function ground(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-doctor-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  spawnSync('git', ['init', '-q', project]);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, DOLLY_HOME: home, DOLLY_USER: 'tester', NO_COLOR: '1', DOLLY_NO_UPDATE_CHECK: '1' };
  delete env.DOLLY_DIR;
  delete env.DOLLY_NO_CACHE;
  const run = (args, extra = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: project, encoding: 'utf8', env: { ...env, ...extra } });
    return { out: `${r.stdout}${r.stderr}`, stdout: r.stdout, code: r.status };
  };
  const store = path.join(project, '.dolly');
  const task = () => path.join(store, 'tasks', fs.readdirSync(path.join(store, 'tasks'))[0]);
  return { root, home, project, store, run, task };
}

function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = `${fs.statSync(p).mtimeMs} ${fs.readFileSync(p, 'utf8')}`;
    }
  };
  walk(dir);
  return out;
}

const findings = (r) => JSON.parse(r.stdout).groups.flatMap((g) => g.findings.map((f) => ({ ...f, group: g.id })));

test('a healthy store: exit 0, and --json groups every check', (t) => {
  const g = ground(t);
  g.run(['init', '--yes', '--agents', 'claude']);
  g.run(['new', 'Healthy']);
  const r = g.run(['doctor', '--json']);
  assert.equal(r.code, 0, r.out);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.deepEqual(j.groups.map((x) => x.id), ['store', 'renderings', 'lock', 'cache', 'privacy', 'git', 'install', 'identity', 'versions']);
  assert.ok(findings(r).some((f) => f.code === 'installed' && /claude \(local/.test(f.message)));
});

test('doctor writes nothing — no migration, no render, no cache, no lock — even with work pending', (t) => {
  const g = ground(t);
  g.run(['init', '--yes', '--no-agents']);
  g.run(['new', 'Lagging']);
  g.run(['step', fs.readdirSync(path.join(g.store, 'tasks'))[0].slice(0, 8), '-m', 'did a thing']);
  const md = path.join(g.task(), 'task.md');
  fs.writeFileSync(md, fs.readFileSync(md, 'utf8').split('\n').filter((l) => !l.includes('did a thing')).join('\n'));
  fs.writeFileSync(path.join(g.store, '.gitignore'), 'local.json\n');
  fs.rmSync(path.join(g.store, '.local'), { recursive: true, force: true });
  const before = { project: snapshot(g.project), home: snapshot(g.home) };
  const r = g.run(['doctor']);
  assert.match(r.out, /task\.md — lags log\.jsonl/);
  assert.match(r.out, /\.gitignore lacks .*\.local\//);
  assert.deepEqual({ project: snapshot(g.project), home: snapshot(g.home) }, before);
});

test('doctor runs where every other command refuses: a newer store, a config that does not parse', (t) => {
  const g = ground(t);
  g.run(['init', '--yes', '--no-agents']);
  g.run(['new', 'Old']);
  const cfg = path.join(g.store, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, 'utf8')), version: 99 }));
  assert.equal(g.run(['new', 'Refused']).code, 1);
  const newer = g.run(['doctor', '--json']);
  assert.equal(newer.code, 1);
  assert.ok(findings(newer).some((f) => f.code === 'newer-store' && f.severity === 'error'));

  fs.writeFileSync(cfg, '{"version": 10,');
  const broken = g.run(['doctor']);
  assert.equal(broken.code, 1);
  assert.match(broken.out, /config\.json — .*not valid JSON/);
});

test('--fix lists, then repairs only the safe things; a hand-edited block and a secret are left to a person', (t) => {
  const g = ground(t);
  g.run(['init', '--yes', '--no-agents']);
  g.run(['new', 'Fixme']);
  g.run(['step', fs.readdirSync(path.join(g.store, 'tasks'))[0].slice(0, 8), '-m', 'kept step']);
  const md = path.join(g.task(), 'task.md');
  fs.writeFileSync(md, fs.readFileSync(md, 'utf8').split('\n').filter((l) => !l.includes('kept step')).join('\n'));
  fs.writeFileSync(path.join(g.store, '.gitignore'), 'local.json\n*.tmp-*\n');
  fs.writeFileSync(path.join(g.store, '.gitattributes'), '');
  fs.mkdirSync(path.join(g.store, '.local'), { recursive: true });
  fs.writeFileSync(path.join(g.store, '.local', 'write.lock'), '999999 a crashed writer\n');
  const edited = '# R\n\n<!-- dolly:instructions -->\nmy own words about dolly\n<!-- /dolly:instructions -->\n';
  fs.writeFileSync(path.join(g.project, 'CLAUDE.md'), edited);
  const token = `ghp_${'a1B2'.repeat(9)}`;
  fs.writeFileSync(path.join(g.store, 'notes.md'), `token ${token}\n`);

  const r = g.run(['doctor', '--fix']);
  const fixing = r.out.indexOf('fixing:');
  assert.ok(fixing !== -1 && fixing < r.out.indexOf('✓ removed the dead lock'), r.out);
  assert.match(r.out, /- clear the dead writer’s lock/);
  assert.match(r.out, /- re-render \S+ from its record/);
  assert.equal(fs.existsSync(path.join(g.store, '.local', 'write.lock')), false);
  assert.match(fs.readFileSync(md, 'utf8'), /kept step/);
  assert.match(fs.readFileSync(path.join(g.store, '.gitignore'), 'utf8'), /^\.local\/$/m);
  assert.match(fs.readFileSync(path.join(g.store, '.gitattributes'), 'utf8'), /tasks\/\*\/log\.jsonl merge=union/);
  assert.equal(fs.readFileSync(path.join(g.project, 'CLAUDE.md'), 'utf8'), edited, 'not dolly’s to overwrite unasked');
  assert.match(fs.readFileSync(path.join(g.store, 'notes.md'), 'utf8'), new RegExp(token));
  assert.equal(r.code, 1, 'the secret is still an error');
  assert.ok(!r.out.includes(token), 'a secret is never printed');
  assert.match(r.out, /notes\.md:1 — looks like a github-token/);
});

test('a block an older dolly wrote, teaching a removed command, is refreshed by --fix', (t) => {
  const g = ground(t);
  // a dolly 0.x block: the `dolly related --files` wording users still carry
  const old = [
    '## dolly — task memory for this repo',
    '',
    '- **Unfamiliar area:** `dolly related --files a.ts,b.ts` (tasks that touched that code).',
  ].join('\n');
  fs.writeFileSync(path.join(g.home, 'CLAUDE.md'), '');
  fs.mkdirSync(path.join(g.home, '.claude'));
  fs.writeFileSync(path.join(g.home, '.claude', 'CLAUDE.md'), `# mine\n\n<!-- dolly:instructions -->\n<!-- dolly 0.9.0 -->\n${old}\n<!-- /dolly:instructions -->\n`);
  const r = g.run(['doctor']);
  assert.match(r.out, /\.claude\/CLAUDE\.md — instruction block from dolly 0\.9\.0 — teaches `dolly related --files`, which was removed/);
  g.run(['doctor', '--fix']);
  const after = fs.readFileSync(path.join(g.home, '.claude', 'CLAUDE.md'), 'utf8');
  assert.ok(after.startsWith('# mine\n\n<!-- dolly:instructions -->\n<!-- dolly '));
  assert.doesNotMatch(after, /related --files/);
});

test('recorded paths that are gone are one info line — a count and a pointer, not a finding per file', (t) => {
  const g = ground(t);
  g.run(['init', '--yes', '--no-agents']);
  g.run(['new', 'Moves files']);
  const id = fs.readdirSync(path.join(g.store, 'tasks'))[0].slice(0, 8);
  fs.writeFileSync(path.join(g.project, 'kept.ts'), '');
  const clean = findings(g.run(['doctor', '--json']));
  assert.equal(clean.filter((f) => f.code === 'files-gone').length, 0);
  g.run(['step', id, '-m', 'touched three', '--files', 'kept.ts,src/gone-a.ts,src/gone-b.ts']);
  const r = g.run(['doctor', '--json']);
  assert.equal(r.code, 0, 'history, not damage');
  const gone = findings(r).filter((f) => f.code === 'files-gone');
  assert.equal(gone.length, 1);
  assert.equal(gone[0].severity, 'info');
  assert.equal(gone[0].group, 'store');
  assert.match(gone[0].message, /^2 file path\(s\) steps recorded are no longer in the project .*src\/gone-a\.ts, src\/gone-b\.ts.*`dolly why <new path>` follows git renames/);
});

test('a command dolly stopped shipping, and hooks registered twice, are reported', (t) => {
  const g = ground(t);
  fs.mkdirSync(path.join(g.project, '.claude'));
  g.run(['install', 'claude']);
  fs.writeFileSync(path.join(g.project, '.claude', 'commands', 'dolly', 'checkpoint.md'), 'mine\n');
  fs.writeFileSync(path.join(g.project, '.claude', 'commands', 'dolly', 'memo.md'), OLD_MEMO);
  fs.copyFileSync(path.join(g.project, '.claude', 'settings.json'), path.join(g.project, '.claude', 'settings.local.json'));
  const r = g.run(['doctor', '--json']);
  const f = findings(r);
  assert.ok(f.some((x) => x.code === 'foreign' && x.file.endsWith('checkpoint.md')), 'not provably dolly’s: reported, left');
  const memo = f.find((x) => x.code === 'no-longer-shipped');
  assert.ok(memo?.file.endsWith('memo.md') && /re-run `dolly install claude --local --no-mcp`/.test(memo.fix), JSON.stringify(memo));
  g.run(['doctor', '--fix']);
  assert.equal(fs.existsSync(path.join(g.project, '.claude', 'commands', 'dolly', 'memo.md')), false);
  assert.ok(fs.existsSync(path.join(g.project, '.claude', 'commands', 'dolly', 'checkpoint.md')));
  assert.ok(f.some((x) => x.code === 'hooks-twice' && /Stop hook is registered 2 times/.test(x.message)));
});
