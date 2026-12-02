/**
 * `dolly pr`: a task as a pull-request description (core/pr.ts), printed —
 * and, only on `--create`, handed to `gh pr create`.
 *
 * Printing is a read: any ref a read takes, no network. Opening a PR is an
 * outward action, so `--create` wants a ref that names the task exactly (as a
 * write does), and off a person's terminal — inside an agent, in CI, in a
 * pipe — a second flag, `--yes`, saying someone asked for it. Hooks never get
 * here: they run their own entry (cli.ts runInHost) and never call gh.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bool, str, type Args } from '../core/args.js';
import { prDraft, storeInRepo } from '../core/pr.js';
import { color } from '../core/render.js';
import { notAHuman } from '../core/tty.js';
import { fail, jsonOut, openStore, refArg, resolveRef } from './shared.js';

/** the executable a shell would run for `name`, or null */
function onPath(name: string): string | null {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const f = path.join(dir, `${name}${ext}`);
      try {
        fs.accessSync(f, fs.constants.X_OK);
        if (fs.statSync(f).isFile()) return f;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

export async function cmdPr(args: Args): Promise<void> {
  const create = bool(args, 'create');
  const json = bool(args, 'json');
  if (create && json) fail('--create runs `gh pr create`; --json only prints — pick one');
  if (!create && (bool(args, 'yes') || bool(args, 'draft') || str(args, 'base') !== undefined)) {
    fail('--yes, --draft and --base go with --create');
  }
  const store = openStore();
  const task = await resolveRef(store, refArg(args), create ? 'write' : 'read');
  const draft = prDraft(store, task);

  if (!create) {
    if (json) return jsonOut(draft);
    process.stdout.write(`${draft.title}\n\n${draft.body}\n`);
    return;
  }

  const why = notAHuman();
  if (why && !bool(args, 'yes')) {
    fail(
      `--create opens a pull request on GitHub, and ${why}. ` +
        `Print the description with \`dolly pr ${draft.id}\`, or re-run with --yes when a person asked for this PR to be opened.`,
    );
  }
  if (!onPath('gh')) fail(`gh (the GitHub CLI) is not on PATH — install it, or open the PR yourself with the text \`dolly pr ${draft.id}\` prints`);
  if (!storeInRepo(store)) {
    process.stderr.write(color.yellow(`dolly: ${draft.id} lives in a private store — the PR description publishes its spec, criteria and step summaries\n`));
  }

  // the body goes by file: no shell, no argv length limit, nothing to quote
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dolly-pr-'));
  const file = path.join(dir, 'body.md');
  let r: ReturnType<typeof spawnSync>;
  try {
    fs.writeFileSync(file, `${draft.body}\n`, { mode: 0o600 });
    const argv = ['pr', 'create', '--title', draft.title, '--body-file', file];
    if (bool(args, 'draft')) argv.push('--draft');
    const base = str(args, 'base');
    if (base) argv.push('--base', base);
    process.stderr.write(color.dim(`dolly: gh ${argv.map((a) => (/^[\w./:=-]+$/.test(a) ? a : JSON.stringify(a))).join(' ')}\n`));
    r = spawnSync('gh', argv, { stdio: 'inherit' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (r.error) fail(`could not run gh: ${r.error.message}`);
  if (r.status !== 0) process.exitCode = r.status ?? 1;
}
