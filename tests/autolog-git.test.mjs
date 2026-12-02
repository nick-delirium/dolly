// Auto-log decides whether a turn changed the project from git — the working
// tree at the end of this conversation's previous turn against now — not only
// from the file-editing tool calls the transcript names. A `sed -i`, a
// `git mv`, codegen and subagents leave no Write/Edit behind.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Store } from '../dist/core/store.js';
import { createTask, linkSession, logSection, reload, saveTask, setStatus, stepEntries } from '../dist/core/task.js';
import { sandbox } from './helpers.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
const escapeCwd = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');
const line = (o) => `${JSON.stringify(o)}\n`;

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });
}

function dolly(sb, args, input = '', env = {}) {
  return execFileSync(process.execPath, [CLI, ...args], {
    cwd: sb.dir,
    input,
    encoding: 'utf8',
    env: { ...process.env, DOLLY_DIR: sb.store, DOLLY_USER: 'tester', NO_COLOR: '1', DOLLY_NO_UPDATE_CHECK: '1', DOLLY_TRANSCRIPT_DIR: path.join(sb.dir, '..', `${path.basename(sb.dir)}-transcripts`), ...env },
  });
}

/** one human turn: the prompt, then what the agent ran and said */
function turn(cwd, uuid, at, tools, text, extra = {}) {
  return [
    line({ type: 'user', uuid, timestamp: at, cwd, origin: { kind: 'human' }, message: { role: 'user', content: 'do the thing' } }),
    line({
      type: 'assistant',
      uuid: `a-${uuid}`,
      timestamp: at,
      ...extra,
      message: { role: 'assistant', content: [...tools.map(([name, input]) => ({ type: 'tool_use', name, input })), { type: 'text', text }] },
    }),
  ].join('');
}

function plant(sb, session, cwd, body) {
  const dir = path.join(sb.dir, '..', `${path.basename(sb.dir)}-transcripts`, escapeCwd(cwd));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${session}.jsonl`), body);
}

/** a git repo holding the store, a working task attached to `session`, and its session start */
function repo(t, session) {
  const sb = sandbox();
  t.after(() => {
    sb.cleanup();
    fs.rmSync(path.join(sb.dir, '..', `${path.basename(sb.dir)}-transcripts`), { recursive: true, force: true });
  });
  git(sb.dir, 'init', '-q');
  fs.mkdirSync(path.join(sb.dir, 'src'));
  fs.writeFileSync(path.join(sb.dir, 'src', 'flags.ts'), 'export const old = 1;\n');
  fs.writeFileSync(path.join(sb.dir, 'README.md'), '# r\n');
  git(sb.dir, 'add', '-A');
  git(sb.dir, 'commit', '-qm', 'init');
  const store = Store.open();
  const task = createTask(store, { title: 'Rename the flag' });
  setStatus(store, reload(store, task), 'working');
  const fresh = reload(store, task);
  linkSession(fresh, session);
  saveTask(fresh);
  dolly(sb, ['hook', 'session-start'], JSON.stringify({ session_id: session, hook_event_name: 'SessionStart' }));
  return { sb, task };
}

const stop = (session) => JSON.stringify({ session_id: session, hook_event_name: 'Stop' });
const later = () => new Date(Date.now() + 60_000).toISOString();

test('a turn that changed a file through Bash is auto-logged, with the file', (t) => {
  const { sb, task } = repo(t, 'bash-1');
  fs.writeFileSync(path.join(sb.dir, 'src', 'flags.ts'), 'export const renamed = 1;\n'); // what `sed -i` did
  plant(sb, 'bash-1', sb.dir, turn(sb.dir, 'u1', later(), [['Bash', { command: "sed -i '' s/old/renamed/ src/flags.ts" }]], 'Renamed the old flag across the module.'));
  const out = dolly(sb, ['hook', 'stop'], stop('bash-1'));
  assert.match(out, /auto-logged 1 step/);
  const after = reload(Store.open(), task);
  assert.match(logSection(after), /Renamed the old flag/);
  assert.deepEqual(stepEntries(after.dir).at(-1).files, ['src/flags.ts']);
  // the next turn starts from this tree: nothing new, nothing logged
  plant(sb, 'bash-1', sb.dir, turn(sb.dir, 'u1', later(), [['Bash', { command: 'true' }]], 'Renamed the old flag across the module.') + turn(sb.dir, 'u2', later(), [['Bash', { command: 'ls' }]], 'Looked around.'));
  assert.doesNotMatch(dolly(sb, ['hook', 'stop'], stop('bash-1')), /auto-logged/);
});

test('a commit made during the turn counts as its change', (t) => {
  const { sb, task } = repo(t, 'commit-1');
  fs.writeFileSync(path.join(sb.dir, 'README.md'), '# r\n\nmore\n');
  git(sb.dir, 'commit', '-qam', 'docs');
  plant(sb, 'commit-1', sb.dir, turn(sb.dir, 'u1', later(), [['Bash', { command: 'git commit -am docs' }]], 'Documented the release steps and committed them.'));
  assert.match(dolly(sb, ['hook', 'stop'], stop('commit-1')), /auto-logged 1 step/);
  assert.deepEqual(stepEntries(reload(Store.open(), task).dir).at(-1).files, ['README.md']);
});

test('a turn that only read is not credited with what changed meanwhile', (t) => {
  const { sb, task } = repo(t, 'read-1');
  // another conversation in the same checkout edits a file
  fs.writeFileSync(path.join(sb.dir, 'src', 'flags.ts'), 'export const theirs = 1;\n');
  plant(sb, 'read-1', sb.dir, turn(sb.dir, 'u1', later(), [['Read', { file_path: path.join(sb.dir, 'src', 'flags.ts') }]], 'The flag is defined in src/flags.ts.'));
  assert.doesNotMatch(dolly(sb, ['hook', 'stop'], stop('read-1')), /auto-logged/);
  assert.equal(reload(Store.open(), task).meta.steps, 0);
});

test('a pi or opencode turn that reports no files but changed the tree is logged', (t) => {
  const { sb, task } = repo(t, 'pi-1');
  fs.writeFileSync(path.join(sb.dir, 'src', 'gen.ts'), '// generated\n');
  const payload = { session: 'pi-1', turn: 't1', turnStartMs: Date.now() + 1000, text: 'Generated the client from the schema.', tools: ['bash'], files: [] };
  dolly(sb, ['hook', 'stop', '--from-stdin'], JSON.stringify(payload));
  const after = reload(Store.open(), task);
  assert.match(logSection(after), /Generated the client/);
  assert.match(logSection(after), /src\/gen\.ts/);
});

test('files are recorded relative to the project, whatever directory the session ran in', (t) => {
  const sb = sandbox();
  t.after(() => {
    sb.cleanup();
    fs.rmSync(path.join(sb.dir, '..', `${path.basename(sb.dir)}-transcripts`), { recursive: true, force: true });
  });
  const store = Store.open();
  const task = createTask(store, { title: 'Monorepo' });
  setStatus(store, reload(store, task), 'working');
  const fresh = reload(store, task);
  linkSession(fresh, 'sub-1');
  saveTask(fresh);
  const app = path.join(sb.dir, 'packages', 'app');
  fs.mkdirSync(app, { recursive: true });
  const edits = [
    ['Edit', { file_path: path.join(app, 'src', 'z.ts') }],
    ['Edit', { file_path: path.join(sb.dir, 'README.md') }],
  ];
  // the transcript is filed under where the session ran, and dolly finds it from the project
  plant(sb, 'sub-1', sb.dir, turn(app, 'u1', later(), edits, 'Wired the app into the root docs.'));
  assert.match(dolly(sb, ['hook', 'stop'], stop('sub-1')), /auto-logged 1 step/);
  assert.deepEqual(stepEntries(reload(Store.open(), task).dir).at(-1).files, ['packages/app/src/z.ts', 'README.md']);
});

test('outside git, a turn that may have changed files unseen is named once', (t) => {
  const sb = sandbox();
  t.after(() => {
    sb.cleanup();
    fs.rmSync(path.join(sb.dir, '..', `${path.basename(sb.dir)}-transcripts`), { recursive: true, force: true });
  });
  const store = Store.open();
  const task = createTask(store, { title: 'No repo' });
  setStatus(store, reload(store, task), 'working');
  const fresh = reload(store, task);
  linkSession(fresh, 'nogit-1');
  saveTask(fresh);
  plant(sb, 'nogit-1', sb.dir, turn(sb.dir, 'u1', later(), [['Bash', { command: 'make gen' }]], 'Regenerated.'));
  assert.match(dolly(sb, ['hook', 'stop'], stop('nogit-1')), /outside a git repo auto-log only sees edits/);
  plant(sb, 'nogit-1', sb.dir, turn(sb.dir, 'u1', later(), [['Bash', { command: 'make gen' }]], 'Regenerated.') + turn(sb.dir, 'u2', later(), [['Bash', { command: 'make gen' }]], 'Again.'));
  assert.doesNotMatch(dolly(sb, ['hook', 'stop'], stop('nogit-1')), /outside a git repo/);
});
