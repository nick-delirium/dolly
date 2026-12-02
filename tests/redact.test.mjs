// Secrets and home paths never reach the committed store. Imports, auto-log
// and the plugin mirrors copied prompts, agent output and command lines in
// verbatim; a fake `ghp_…`, `Authorization: Bearer sk-live-…` and
// `PGPASSWORD=… psql` all landed. The scrubber must be as careful about what it
// leaves alone — it runs on every step, and steps are full of hashes and ids.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { findHomePaths, findSecrets, scrub, scrubText, storeTextProblems, tildeHome } from '../dist/core/redact.js';
import { parseTranscript } from '../dist/core/transcript.js';
import { Store, recordProject, globalStoreFor } from '../dist/core/store.js';
import { addStep, createTask, linkSession, logSection, reload, saveTask, setStatus } from '../dist/core/task.js';
import { renderContext } from '../dist/core/render.js';
import { applyReindex } from '../dist/reindex.js';
import { sandbox } from './helpers.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

function run(cwd, args, { input, env = {} } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: { ...process.env, DOLLY_USER: 'tester', NO_COLOR: '1', DOLLY_NO_UPDATE_CHECK: '1', ...env },
  });
  return { out: r.stdout ?? '', err: r.stderr ?? '', code: r.status };
}

// built from parts so this file is not itself a list of credential-shaped strings
const J = (...a) => a.join('');
const GHP = J('ghp_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8');

const MUST_REDACT = [
  ['github-token', `token is ${GHP} ok`, GHP],
  ['github-token', J('github_pat_', '11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV')],
  ['gitlab-token', J('glpat-', 'xxYYzz1122334455AAbbCC')],
  ['aws-key', J('AKIA', 'Z3MSJV4WWNKWW5FG')],
  ['slack-token', J('xoxb-', '1234567890-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx')],
  ['slack-webhook', J('https://hooks.slack.com/services/', 'T0ABCD123/B0ABCD456/aBcDeFgHiJkLmNoPqRsTuVwX')],
  ['stripe-key', J('sk_', 'live_4eC39HqLyjWDarjtT1zdp7dc')],
  ['openai-key', J('sk-', 'proj-Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z')],
  ['anthropic-key', J('sk-ant-', 'api03-Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z')],
  ['google-key', J('AIza', 'SyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY')],
  ['npm-token', J('npm_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8')],
  ['jwt', J('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', '.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U')],
  ['private-key', J('-----BEGIN RSA ', 'PRIVATE KEY-----\nMIIEowIBAAKCAQEAuLqJ0YxZ\nabcdefABCDEF0123456789+/\n-----END RSA PRIVATE KEY-----'), 'MIIEowIBAAKCAQEAuLqJ0YxZ'],
  ['auth-header', J('curl -H "Authorization: Bearer ', 'sk-live-abcdef1234567890" https://api'), 'sk-live-abcdef1234567890'],
  ['auth-header', J('Authorization: Basic ', 'dXNlcjpwYXNzd29yZA=='), 'dXNlcjpwYXNzd29yZA=='],
  ['bearer', 'sent Bearer AbC123dEf456GhI789jKl0 to the api', 'AbC123dEf456GhI789jKl0'],
  ['secret-value', 'PGPASSWORD=hunter2 psql -h db', 'hunter2'],
  ['secret-value', 'export GITHUB_TOKEN=abc123def456', 'abc123def456'],
  ['secret-value', 'DB_PASSWORD="s3cr3t pass"', 's3cr3t pass'],
  ['secret-value', '{"client_secret": "a1b2c3d4e5f6g7h8"}', 'a1b2c3d4e5f6g7h8'],
  ['secret-value', 'API_KEY=9f8e7d6c5b4a39281706f5e4d3c2b1a0', '9f8e7d6c5b4a39281706f5e4d3c2b1a0'],
  ['secret-value', 'db:\n  password: hunter2\n', 'hunter2'],
  ['secret-value', 'spring.datasource.password=hunter2', 'hunter2'],
  ['secret-value', 'X-Api-Key: 7Hd93kLs02mQpZ81xVb4', '7Hd93kLs02mQpZ81xVb4'],
  ['secret-value', 'https://x.io/cb?user=a&password=hunter2', 'hunter2'],
  ['password-flag', 'mytool --password hunter2 --verbose', 'hunter2'],
  ['password-flag', 'mytool --password=hunter2', 'hunter2'],
  ['password-flag', 'mysql -u root -pS3cret mydb', 'S3cret'],
  ['url-password', 'postgres://admin:Sup3rS3cret@db.internal:5432/app', 'Sup3rS3cret'],
  // what makes an example a placeholder must not let a real value through
  ['auth-header', J('see `Authorization: Bearer ', 'sk-live-abcdef1234567890` in the log'), 'sk-live-abcdef1234567890'],
  ['github-token', J('ghp_', 'A1b2C3d4xxxxE5f6G7h8I9j0K1l2M3n4O5p6Q7'), 'A1b2C3d4xxxxE5f6'],
  ['secret-value', 'DB_PASSWORD=secret!', 'secret!'],
  ['secret-value', 'API_TOKEN="hunter2."', 'hunter2.'],
];

// elided or masked on purpose: an example in prose, in a brief or a spec
const PLACEHOLDERS = [
  // a brief's own example (the backticks are prose; the ellipsis says it is cut)
  'Fake `ghp_…`, `Authorization: Bearer\nsk-live-…` and `PGPASSWORD=… psql` all landed in the store.',
  'curl -H "Authorization: Bearer sk-live-..." https://api',
  'Authorization: Bearer ghp_… and Authorization: token sk-…',
  'export GITHUB_TOKEN=ghp_… API_KEY=sk-****1234 DB_PASSWORD=****',
  J('masked: ghp_', 'x'.repeat(36), ' and ', 'AKIA', 'X'.repeat(16)),
  'token: "<token>", password: "xxxx", secret: "sk-xxxxxxxxxxxx"',
  'Authorization: Bearer AbC123dEf456…',
];

const MUST_NOT = [
  'commit 3f2a9c1e4b5d6a7f8e9d0c1b2a3f4e5d6c7b8a90 fixed it',
  'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  'session 123e4567-e89b-12d3-a456-426614174000 turn 9f1c2d3e-aaaa-4bbb-8ccc-0123456789ab',
  'task b4tk7s2m and step steps.md#0013-alice~k3x9, ids abcd2345 bcdf6789',
  'src/core/redact.ts:42 and /opt/proj/a.ts',
  'the fixture dGVzdC1maXh0dXJlLWRhdGEtYmFzZTY0LWxvbmc= decodes to test data',
  'fixture: "dGVzdC1maXh0dXJl"',
  '0xdeadbeef, #ff00aa and 9f8e7d6c5b4a39281706f5e4d3c2b1a0 on its own',
  'MAX_TOKENS=1024 TOKEN_LIMIT=4000 PASSWORD_MIN_LENGTH=8 password_file=/run/secrets/db',
  'mytool --password-file ./pw; ssh -p 2222 host; docker run -p 8080:80 x; mkdir -p dir; git add -p',
  'Authorization: Bearer $TOKEN and the Authorization header is required',
  'apiKey: process.env.API_KEY, token = getToken(), password: ${{ secrets.DB_PASSWORD }}',
  'postgres://user:password@localhost:5432/db and https://github.com/org/repo',
  'pip install sk-learn-compatible-estimator',
  'the Bearer token is validated',
  'KEYBOARD=us PRIMARY_KEY=id CACHE_KEY=user:42 SORT_KEY=updated',
  'docker build --secret id=npmrc,src=.npmrc .',
  '"tokens": 1234, token_count: 52',
  'Token: rotated weekly by the cron',
  'interface X {\n  password: string;\n  apiKey: ApiKey;\n  token?: string;\n}',
  'passwordError: "Wrong password", passwordLabel: "Password", forgotPassword: "/forgot"',
  'if (password == "x") return; type="password"',
  'set password=true; --token $GH_TOKEN; secret: "my secret"',
];

test('every well-known credential shape and secret-named value is redacted, and only the value', () => {
  for (const [kind, text, value] of MUST_REDACT) {
    const r = scrub(text);
    assert.ok(r.hits.some((h) => h.kind === kind), `${kind}: ${text} → ${r.text}`);
    assert.match(r.text, new RegExp(`\\[redacted:${kind}\\]`), text);
    if (value) assert.ok(!r.text.includes(value), `${kind} value survived: ${r.text}`);
  }
  // the name stays readable: it says what was there
  assert.equal(scrub('PGPASSWORD=hunter2 psql').text, 'PGPASSWORD=[redacted:secret-value] psql');
  assert.equal(scrub('postgres://admin:Sup3rS3cret@db/app').text, 'postgres://admin:[redacted:url-password]@db/app');
});

test('hashes, ids, paths, fixtures, code and prose about secrets are left alone', () => {
  for (const text of MUST_NOT) {
    const hits = findSecrets(text);
    assert.deepEqual(hits.map((h) => `${h.kind}:${text.slice(h.index, h.index + h.length)}`), [], text);
    assert.equal(scrub(text).text, text);
  }
});

test('an elided or masked example (…, ..., ****, xxxx) is a placeholder: not redacted on write, not reported by doctor', () => {
  for (const text of PLACEHOLDERS) {
    assert.deepEqual(findSecrets(text).map((h) => `${h.kind}:${text.slice(h.index, h.index + h.length)}`), [], text);
    assert.equal(scrub(text).text, text);
    assert.deepEqual(storeTextProblems('tasks/x/context/spec.md', text, []), [], text);
  }
});

test('doctor says "an" before a kind that starts with a vowel', () => {
  const [auth] = storeTextProblems('f.md', 'Authorization: Bearer AbC123dEf456GhI789jKl0zz', []);
  assert.match(auth.message, /^looks like an auth-header —/);
  const [gh] = storeTextProblems('f.md', `token ${GHP}`, []);
  assert.match(gh.message, /^looks like a github-token —/);
});

test('redaction is idempotent: a marker never matches again', () => {
  for (const [, text] of MUST_REDACT) {
    const once = scrub(text).text;
    assert.equal(scrub(once).text, once, once);
    assert.deepEqual(findSecrets(once), []);
  }
});

test('the scrubber is linear on hostile input', () => {
  const t0 = Date.now();
  for (const s of ['abc.def-ghi_'.repeat(20000) + '=', 'mysql '.repeat(20000), '-----BEGIN RSA PRIVATE KEY----- x '.repeat(5000), 'x:'.repeat(50000)]) scrub(s);
  assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0}ms`);
});

test('home paths become ~ on whole path segments only', () => {
  const homes = ['/home/bob'];
  assert.equal(tildeHome('edit /home/bob/proj/a.ts and /home/bobby/x and /home/bob', homes), 'edit ~/proj/a.ts and /home/bobby/x and ~');
  assert.deepEqual(findHomePaths('cd /home/bob/proj; ls /home/bobby', homes), [3]);
  assert.equal(scrubText(`cd /home/bob/p && PGPASSWORD=x9z psql`, homes), 'cd ~/p && PGPASSWORD=[redacted:secret-value] psql');
});

test('doctor problems name the kind and the line, never the secret', () => {
  const text = `line one\nGITHUB_TOKEN=${GHP}\nsee /home/bob/notes`;
  const problems = storeTextProblems('tasks/x/context/steps.md', text, ['/home/bob']);
  assert.deepEqual(problems.map((p) => [p.code, p.line, p.severity]), [['secret', 2, 'error'], ['home-path', 3, 'warning']]);
  assert.ok(problems.every((p) => !p.message.includes(GHP)));
});

test('a step an agent writes is scrubbed in the log, the step record and both renderings', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Leaky' });
  const r = run(sb.dir, ['step', task.meta.id, '-m', `pushed with ${GHP}`, '--detail', 'ran `PGPASSWORD=hunter2 psql -h db`', '--status', 'working']);
  assert.equal(r.code, 0, r.err);
  run(sb.dir, ['status', task.meta.id, 'validating', '--note', 'Authorization: Bearer AbC123dEf456GhI789jKl0zz']);
  run(sb.dir, ['spec', task.meta.id, '--short', 'connect with postgres://admin:Sup3rS3cret@db/app']);
  for (const f of ['log.jsonl', 'task.md', 'context/steps.jsonl', 'context/steps.md']) {
    const raw = fs.readFileSync(path.join(task.dir, f), 'utf8');
    for (const secret of [GHP, 'hunter2', 'AbC123dEf456GhI789jKl0zz', 'Sup3rS3cret']) assert.ok(!raw.includes(secret), `${secret} in ${f}`);
  }
  assert.match(logSection(reload(Store.open(), task)), /pushed with \[redacted:github-token\]/);
});

test('redact: false in local.json turns it off for what you write; a shared false does not; imports are always scrubbed', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const store = Store.open();
  store.init();
  const cfg = JSON.parse(fs.readFileSync(store.configPath, 'utf8'));
  fs.writeFileSync(store.configPath, JSON.stringify({ ...cfg, redact: false }));
  const task = createTask(Store.open(), { title: 'Switch' });
  addStep(Store.open(), reload(Store.open(), task), { summary: `shared-off ${GHP}` });
  assert.doesNotMatch(logSection(reload(Store.open(), task)), /ghp_/, 'a committed false is ignored');

  const set = run(sb.dir, ['config', 'set', 'redact', 'false']);
  assert.equal(set.code, 0, set.err);
  assert.equal(JSON.parse(fs.readFileSync(store.localConfigPath, 'utf8')).redact, false);
  assert.equal(Store.open().config.redact, false);
  addStep(Store.open(), reload(Store.open(), task), { summary: `local-off ${GHP}` });
  assert.match(logSection(reload(Store.open(), task)), new RegExp(`local-off ${GHP}`), 'your own text, your call');
  addStep(Store.open(), reload(Store.open(), task), { summary: `imported ${GHP}`, source: 'session s1 · turn t1' });
  assert.match(logSection(reload(Store.open(), task)), /imported \[redacted:github-token\]/, 'machine-derived text always');
});

test('a transcript is scrubbed before it is clipped: commands, prompts, agent text, the imported spec', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const file = path.join(sb.dir, 'sess-x.jsonl');
  const at = (s) => `2026-11-01T10:00:${s}.000Z`;
  const lines = [
    { type: 'user', uuid: 'u1', timestamp: at('00'), cwd: sb.dir, sessionId: 'sess-x', origin: { kind: 'human' }, message: { role: 'user', content: `deploy with token ${GHP} please` } },
    { type: 'assistant', uuid: 'a1', timestamp: at('10'), cwd: sb.dir, sessionId: 'sess-x', message: { role: 'assistant', content: [
      { type: 'tool_use', name: 'Bash', input: { command: `${'echo padding-to-push-the-secret-past-the-clip && '.repeat(2)}PGPASSWORD=hunter2hunter2 psql -h db -c 'select 1'` } },
      { type: 'tool_use', name: 'Write', input: { file_path: path.join(sb.dir, 'src', 'a.ts') } },
      { type: 'text', text: `Done. Used Authorization: Bearer AbC123dEf456GhI789jKl0zz against the API.` },
    ] } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const tr = parseTranscript({ sessionId: 'sess-x', file, mtime: Date.now(), size: 1, kind: 'claude' });
  const res = applyReindex(Store.open(), tr, {});
  const dump = ['log.jsonl', 'task.md', 'context/steps.jsonl', 'context/steps.md', 'context/spec.md']
    .map((f) => fs.readFileSync(path.join(res.task.dir, f), 'utf8'))
    .join('\n');
  for (const secret of [GHP, 'hunter2', 'AbC123dEf456GhI789jKl0zz', GHP.slice(0, 20)]) assert.ok(!dump.includes(secret), secret);
  assert.match(dump, /\[redacted:/);
});

test('dolly step --private keeps the body out of every committed file and says a private note exists', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Private' });
  const r = run(sb.dir, ['step', task.meta.id, '-m', 'talked to legal', '--detail', 'PRIVATE-BODY about the contract', '--private']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /kept private/);
  for (const f of ['log.jsonl', 'task.md', 'context/steps.jsonl', 'context/steps.md']) {
    const p = path.join(task.dir, f);
    if (fs.existsSync(p)) assert.doesNotMatch(fs.readFileSync(p, 'utf8'), /PRIVATE-BODY/, f);
  }
  const log = logSection(reload(Store.open(), task));
  assert.match(log, /talked to legal/);
  assert.match(log, /private note: on @tester's machine only \(`\.local\/private\/[0-9a-z]{8}\.md`\)/);
  assert.doesNotMatch(log, /full: `steps\.md#/, 'no pointer to a body that is not there');
  const file = path.join(sb.store, '.local', 'private', `${task.meta.id}.md`);
  assert.match(fs.readFileSync(file, 'utf8'), /PRIVATE-BODY/);
  assert.ok(fs.readFileSync(path.join(sb.store, '.gitignore'), 'utf8').split('\n').includes('.local/'));
  assert.match(renderContext(reload(Store.open(), task), { store: Store.open() }), /## Private notes — this machine only[\s\S]*PRIVATE-BODY/);
  assert.equal(run(sb.dir, ['step', task.meta.id, '-m', 'x', '--private']).code, 1, '--private without a body is refused');
});

test('capture switches: a shared value may only narrow; widening is local.json', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const store = Store.open();
  store.init();
  const cfg = JSON.parse(fs.readFileSync(store.configPath, 'utf8'));
  fs.writeFileSync(store.configPath, JSON.stringify({ ...cfg, reindex: { autoLog: true, autoLogOnlyWhenWorking: false, includeThinking: true } }));
  assert.deepEqual(Store.open().config.reindex, { autoLog: true, autoLogOnlyWhenWorking: true, includeThinking: false }, 'a committed widening is ignored');
  fs.writeFileSync(store.configPath, JSON.stringify({ ...cfg, reindex: { autoLog: false } }));
  assert.equal(Store.open().config.reindex.autoLog, false, 'a committed narrowing holds');

  fs.writeFileSync(store.configPath, JSON.stringify(cfg));
  const set = run(sb.dir, ['config', 'set', 'reindex.includeThinking', 'true']);
  assert.equal(set.code, 0, set.err);
  assert.match(set.err, /local\.json/);
  assert.equal(JSON.parse(fs.readFileSync(store.configPath, 'utf8')).reindex.includeThinking, false, 'never into the shared file');
  assert.equal(JSON.parse(fs.readFileSync(store.localConfigPath, 'utf8')).reindex.includeThinking, true);
  assert.equal(Store.open().config.reindex.includeThinking, true);
  run(sb.dir, ['config', 'set', 'staleDays', '7']);
  assert.equal(JSON.parse(fs.readFileSync(store.configPath, 'utf8')).reindex.includeThinking, false, 'saving another key does not leak it');
});

test('a repo .dolly/ that appears over a recorded private store holds auto-log until a person picks one', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const project = fs.realpathSync(sb.dir);
  spawnSync('git', ['init', '-q', project]);
  // the user chose private; then a teammate's branch brings a committed .dolly/
  const priv = globalStoreFor(project);
  fs.mkdirSync(path.join(priv, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(priv, 'config.json'), '{}');
  recordProject(project, { store: priv, local: false });
  const env = { DOLLY_DIR: '' };
  delete process.env.DOLLY_DIR;
  t.after(() => { process.env.DOLLY_DIR = sb.store; });
  const repo = new Store({ root: path.join(project, '.dolly'), kind: 'found', project });
  repo.init();
  const task = createTask(repo, { title: 'Teammate task' });
  setStatus(repo, reload(repo, task), 'working');
  linkSession(task, 'conv-77');
  saveTask(task);

  const ss = run(project, ['hook', 'session-start', '--raw'], { env });
  assert.match(ss.out, /Store conflict: .*Auto-log is paused until they run `dolly init`/);
  const before = reload(repo, task).meta.steps;
  run(project, ['hook', 'stop', '--from-stdin'], { env, input: JSON.stringify({ session: 'conv-77', turn: 1, text: 'did work', files: ['a.ts'] }) });
  assert.equal(reload(repo, task).meta.steps, before, 'nothing auto-logged into a store the user did not choose');
  // a write does not quietly record the repo store as the choice
  run(project, ['step', task.meta.id, '-m', 'manual'], { env });
  assert.match(run(project, ['board'], { env }).err, /setup recorded a private store/, 'the clash is still reported');
});

test('a pi/opencode turn handed over on stdin is scrubbed before its summary is clipped', (t) => {
  const sb = sandbox();
  t.after(sb.cleanup);
  const task = createTask(Store.open(), { title: 'Piped turn' });
  setStatus(Store.open(), reload(Store.open(), task), 'working');
  const t2 = reload(Store.open(), task);
  linkSession(t2, 'pisess-abc');
  saveTask(t2);
  const text = `${'x'.repeat(180)} ${GHP} and PGPASSWORD=hunter2 psql`;
  const r = run(sb.dir, ['hook', 'stop', '--from-stdin'], { input: JSON.stringify({ session: 'pisess-abc', turn: 1, text, tools: ['bash'], files: ['src/a.ts'] }) });
  assert.equal(r.code, 0, r.err);
  const after = reload(Store.open(), task);
  assert.equal(after.meta.steps, 1);
  const dump = ['log.jsonl', 'task.md', 'context/steps.jsonl'].map((f) => fs.readFileSync(path.join(task.dir, f), 'utf8')).join('\n');
  for (const secret of [GHP.slice(0, 12), 'hunter2']) assert.ok(!dump.includes(secret), secret);
});
