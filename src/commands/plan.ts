/**
 * `dolly plan`: the planning gate — start a task in `planning`, fill its
 * sections and Q&A from the interview, check what is missing, finalize it into
 * a spec.
 */
import path from 'node:path';
import { bool, str, type Args } from '../core/args.js';
import {
  addPlanQA,
  checkPlan,
  finalizePlan,
  readPlan,
  setPlanSection,
  startPlan,
  PLAN_PROMPTS,
} from '../core/plan.js';
import { codeMapLine } from '../core/project.js';
import { color, printableLine } from '../core/render.js';
import { fail, guardDone, jsonOut, openStore, resolveRef, taskJson, textFrom, warnOverlap } from './shared.js';

export async function cmdPlan(args: Args): Promise<void> {
  const sub = args.positional[1];
  if (!sub) fail('usage: dolly plan <start|set|qa|check|finalize> ...');

  if (sub === 'start') {
    const store = openStore(false);
    store.init();
    const title = args.positional.slice(2).join(' ').trim();
    if (!title) fail('usage: dolly plan start "<title>" [--brief t]');
    const brief = textFrom(args, { inline: 'brief', file: 'brief-file' }) ?? '';
    warnOverlap(store, title);
    const task = startPlan(store, title, brief);
    if (bool(args, 'json')) {
      return jsonOut({ ...taskJson(task), plan: readPlan(task), prompts: PLAN_PROMPTS });
    }
    process.stdout.write(`${color.bold(task.meta.id)} ${task.meta.title} → planning\n`);
    process.stdout.write(`${color.dim(path.join(task.dir, 'context', 'plan.md'))}\n\n`);
    const maps = codeMapLine(store.project);
    process.stdout.write(
      `${color.bold('Before asking anything')}: read the project brief (\`dolly project\`), check \`dolly why <expected files>\` for tasks already in that code, and read the code itself` +
        `${maps ? ' using the available code map' : ''}. Never ask what the repo already answers.\n\n`,
    );
    process.stdout.write('Interview agenda — ask the user about each:\n');
    for (const s of store.config.planSections) {
      process.stdout.write(`  ${color.cyan(s)} — ${PLAN_PROMPTS[s] ?? ''}\n`);
    }
    process.stdout.write(
      `\nFill with: ${color.bold('dolly plan set ' + task.meta.id + ' "<Section>" --text "..."')}\n`,
    );
    process.stdout.write(`Gate: ${color.bold('dolly plan check ' + task.meta.id)}\n`);
    return;
  }

  const store = openStore();
  const ref = args.positional[2] ?? 'current';

  if (sub === 'show') {
    fail('`plan show` was removed — `dolly context <ref>` shows the plan while the task is planning; after that it is `context/plan.md`');
  }

  if (sub === 'set') {
    const task = await resolveRef(store, ref, 'write');
    const section = args.positional[3];
    if (!section) fail('usage: dolly plan set <ref> "<Section>" --text "..."');
    const text = textFrom(args, { inline: 'text', file: 'file' });
    if (text === undefined) fail('need --text or --file (either one takes - for stdin)');
    setPlanSection(store, task, section, text);
    const check = checkPlan(store, task);
    if (bool(args, 'json')) return jsonOut({ task: task.meta.id, section, check });
    process.stdout.write(`plan ${task.meta.id} · "${section}" updated\n`);
    printCheck(check, false);
    return;
  }

  if (sub === 'qa') {
    const task = await resolveRef(store, ref, 'write');
    const q = textFrom(args, { inline: 'question' });
    const a = textFrom(args, { inline: 'answer' });
    if (!q || !a) fail('usage: dolly plan qa <ref> -q "<question>" -a "<answer>"');
    addPlanQA(store, task, q, a);
    if (bool(args, 'json')) return jsonOut({ task: task.meta.id, ok: true });
    process.stdout.write(`plan ${task.meta.id} · Q&A recorded\n`);
    return;
  }

  if (sub === 'check') {
    // the ref is every word: `plan check` takes nothing else
    const task = await resolveRef(store, args.positional.slice(2).join(' ').trim() || 'current');
    const check = checkPlan(store, task);
    if (bool(args, 'json')) return jsonOut({ task: task.meta.id, ...check });
    printCheck(check, true);
    if (!check.ok) process.exitCode = 1;
    return;
  }

  if (sub === 'finalize') {
    guardDone(store, str(args, 'status'));
    const task = await resolveRef(store, args.positional.slice(2).join(' ').trim() || 'current', 'write');
    const check = finalizePlan(store, task, {
      short: textFrom(args, { inline: 'short' }),
      full: textFrom(args, { inline: 'full', file: 'file' }),
      force: bool(args, 'force'),
      nextStatus: str(args, 'status'),
    });
    if (!check.ok) {
      if (bool(args, 'json')) {
        jsonOut({ task: task.meta.id, ...check, ok: false });
      } else {
        process.stderr.write('plan incomplete — finalize blocked\n');
        printCheck(check, true);
        process.stderr.write(`\noverride with --force\n`);
      }
      process.exitCode = 1;
      return;
    }
    if (bool(args, 'json')) return jsonOut({ ...taskJson(task), ok: true });
    process.stdout.write(
      `plan ${task.meta.id} finalized · spec v${task.meta.spec_version} · status ${task.meta.status}\n`,
    );
    return;
  }

  fail(`unknown plan subcommand "${sub}"`);
}

function printCheck(check: ReturnType<typeof checkPlan>, verbose: boolean): void {
  if (check.ok) {
    process.stdout.write(`${color.green('plan complete')} — ready for \`dolly plan finalize\`\n`);
    return;
  }
  if (check.missing.length) {
    process.stdout.write(`${color.yellow('unfilled sections')} (${check.missing.length}):\n`);
    for (const m of check.missing) {
      process.stdout.write(`  ${color.cyan(m)}${verbose ? ` — ${check.prompts[m] ?? ''}` : ''}\n`);
    }
  }
  if (check.openQuestions.length) {
    process.stdout.write(`${color.yellow('open questions')} (${check.openQuestions.length}):\n`);
    for (const q of check.openQuestions) process.stdout.write(`  - ${printableLine(q, 300)}\n`);
  }
  if (verbose) {
    process.stdout.write(
      `\n${color.dim('ask the user, then: dolly plan qa <ref> -q "..." -a "..." · dolly plan set <ref> "<Section>" --text "..."')}\n`,
    );
  }
}
