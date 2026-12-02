/**
 * The curated layers above the step log: the repo brief (`dolly project`), a
 * long task's rollup (`dolly compact`) and dreams (`dolly dream`). Compact and
 * dream share one shape — without `--save` dolly prints the material and the
 * rules, the agent writes the prose, `--save` stores it.
 */
import { bool, num, str, type Args } from '../core/args.js';
import { planCompaction, rollupMaterial, saveRollup } from '../core/compact.js';
import { LESSONS_SOFT_CAP, dayMaterial, dueWeek, listDreams, saveDream, weekMaterial } from '../core/dream.js';
import { handlesOf } from '../core/identity.js';
import { sectionNames } from '../core/md.js';
import {
  codeMapLine,
  ensureProject,
  findSection,
  projectDigest,
  projectFile,
  projectStatus,
  readProject,
  sectionText,
  setProjectSection,
} from '../core/project.js';
import { color, printable, printableLine, shownPath } from '../core/render.js';
import { humanAge } from '../core/time.js';
import { fail, jsonOut, openStore, refArg, resolveRef, textFrom } from './shared.js';

export function cmdProject(args: Args): void {
  const store = openStore();
  const sub = args.positional[1] ?? 'show';

  if (sub === 'set') {
    const section = args.positional[2];
    if (!section) fail('usage: dolly project set "<Section>" --text "..."');
    const text = textFrom(args, { inline: 'text', file: 'file' });
    if (text === undefined) fail('need --text or --file (either one takes - for stdin)');
    ensureProject(store);
    setProjectSection(store, section, text);
    const st = projectStatus(store);
    if (bool(args, 'json')) return jsonOut({ section, ...st });
    process.stdout.write(`project brief · "${section}" updated\n`);
    if (st.missing.length) {
      process.stdout.write(color.dim(`still unfilled: ${st.missing.join(', ')}\n`));
    }
    return;
  }

  if (sub === 'init') {
    ensureProject(store);
    process.stdout.write(`${projectFile(store)}\n`);
    return;
  }

  // `dolly project Invariants` (or `show Invariants`): one section whole — where
  // a clipped brief in a context points
  const wanted = sub === 'show' ? args.positional[2] : sub;
  if (wanted && wanted !== 'show') {
    const src = readProject(store);
    const name = src ? findSection(src, wanted) : null;
    if (!name) {
      fail(
        sub === 'show' || src
          ? `no section "${printableLine(wanted, 60)}" in the brief — ${src ? sectionNames(src).join(', ') : 'there is no brief yet (`dolly project init`)'}`
          : `unknown project subcommand "${printableLine(sub, 60)}" — use show [Section]|set|init`,
      );
    }
    const text = sectionText(src, name);
    if (bool(args, 'json')) return jsonOut({ section: name, text });
    process.stdout.write(`${printable(`### ${name}\n\n${text || '_empty_'}`)}\n`);
    return;
  }

  const st = projectStatus(store);
  const maps = codeMapLine(store.project);
  if (bool(args, 'json')) {
    return jsonOut({ ...st, file: projectFile(store), digest: projectDigest(store), codeMaps: maps });
  }
  if (!st.exists) {
    process.stdout.write(
      `no project brief yet — ${color.bold('dolly project init')} creates one at ${projectFile(store)}\n\n` +
        'It records what is true about this repo, so a new task is not treated as a greenfield project.\n' +
        'Sections to fill:\n',
    );
    for (const [k, v] of Object.entries(st.prompts)) {
      process.stdout.write(`  ${color.cyan(k)} — ${v}\n`);
    }
    return;
  }
  const digest = projectDigest(store);
  process.stdout.write(digest ? `${digest}\n` : color.dim('project brief exists but every section is _TBD_\n'));
  if (st.missing.length) {
    process.stdout.write(`\n${color.yellow('unfilled sections')}: ${st.missing.join(', ')}\n`);
    for (const m of st.missing) process.stdout.write(`  ${color.cyan(m)} — ${st.prompts[m] ?? ''}\n`);
  }
  if (maps) process.stdout.write(`\n${color.bold('code map available')}\n${maps}\n`);
}

/**
 * Without --save: the material and the rules, for the agent to write from.
 * With --save: store what it wrote. dolly never writes the prose itself.
 */
export async function cmdCompact(args: Args): Promise<void> {
  const store = openStore();
  const save = bool(args, 'save');
  const prose = save ? textFrom(args, { file: 'file' }) : undefined;
  if (save && prose === undefined) fail('usage: dolly compact … --save --file <prose.md> (or - for stdin)');
  try {
    const task = await resolveRef(store, refArg(args), save ? 'write' : 'read');
    const keep = num(args, 'keep');
    const through = str(args, 'through');
    if (!save) {
      // "your step 13" resolves here exactly as the save will resolve it
      process.stdout.write(`${rollupMaterial(planCompaction(task, { keep, through, user: handlesOf(store.config, store.user) }))}\n`);
      return;
    }
    if (!through) fail('dolly compact --save needs --through NNNN — copy the save command the material printed');
    const { n, plan } = saveRollup(store, task, prose!, { keep, through });
    if (bool(args, 'json')) return jsonOut({ id: task.meta.id, rollup: n, from: plan.from, through: plan.through, moved: plan.steps.length + plan.rollups.length });
    process.stdout.write(
      `${color.green('✓')} rollup ${String(n).padStart(4, '0')} on ${task.meta.id} covers steps ${plan.from}–${plan.through.replace(/-.*$/, '')} · ` +
        `${plan.steps.length + plan.rollups.length} bod${plan.steps.length + plan.rollups.length === 1 ? 'y' : 'ies'} moved to context/steps.compacted.md\n`,
    );
  } catch (err) {
    fail((err as Error).message);
  }
}

const WEEK_ID = /^\d{4}-W\d{2}$/;

export function cmdDream(args: Args): void {
  const store = openStore();
  const sub = args.positional[1];

  if (sub === 'list') {
    const files = new Map<string, { kind: string; n: number; last: string }>();
    for (const d of listDreams(store)) {
      const f = files.get(d.period) ?? { kind: d.kind, n: 0, last: '' };
      f.n++;
      f.last = d.through;
      files.set(d.period, f);
    }
    if (bool(args, 'json')) return jsonOut([...files].map(([period, f]) => ({ period, ...f })));
    if (!files.size) return void process.stdout.write('no dreams yet — `dolly dream` prints the material for the first\n');
    for (const [period, f] of [...files].reverse()) {
      process.stdout.write(`${period.padEnd(10)}  ${f.kind}  ${f.n} dream${f.n === 1 ? '' : 's'}  ${color.dim(humanAge(f.last))}\n`);
    }
    return;
  }

  if (sub === 'show') {
    const want = args.positional[2];
    const all = listDreams(store);
    const picked = want ? all.filter((d) => d.period === want) : all.slice(-1);
    if (!picked.length) fail(want ? `no dream for ${want} — \`dolly dream list\`` : 'no dreams yet — `dolly dream` prints the material for the first');
    if (bool(args, 'json')) return jsonOut(picked);
    process.stdout.write(`${color.dim(shownPath(picked[0].file))}\n\n${picked.map((d) => d.body).join('\n\n---\n\n')}\n`);
    return;
  }

  // `dolly dream --week [2026-W47]`: the week id is positional
  const week = bool(args, 'week') ? (sub && WEEK_ID.test(sub) ? sub : dueWeek(store)) : undefined;
  if (sub && !(week && sub === week)) fail(`usage: dolly dream [--since 3d] | dolly dream --week [YYYY-Www] | dolly dream show [period] | dolly dream list`);
  if (bool(args, 'week') && !week) fail('no finished week with day dreams waiting to be rolled up — name one: `dolly dream --week 2026-W47`');

  if (bool(args, 'save')) {
    const prose = textFrom(args, { file: 'file' });
    if (prose === undefined) fail('usage: dolly dream --save --through <stamp> --file <dream.md> (or - for stdin)');
    const saved = saveDream(store, prose, { through: str(args, 'through') ?? '', week: week ?? undefined });
    if (bool(args, 'json')) return jsonOut(saved);
    const out = [`${color.green('✓')} dream saved → ${shownPath(saved.file)}`];
    if (saved.lessons.length) {
      out.push('', `Lessons appended to the project brief (${saved.lessons.length}):`, ...saved.lessons.map((l) => `  - ${l}`));
    }
    if (saved.lessonsTotal > LESSONS_SOFT_CAP) {
      out.push('', color.yellow(`The brief's Lessons has ${saved.lessonsTotal} bullets — merge or retire some: \`dolly project Lessons\`, then \`dolly project set Lessons --file …\`.`));
    }
    if (saved.proposals.length) {
      out.push(
        '',
        `Proposed brief edits — NOT applied; the human decides, then \`dolly project set "<Section>" --text ...\` (${saved.proposals.length}):`,
        ...saved.proposals.map((l) => `  - ${l}`),
      );
    }
    process.stdout.write(`${out.join('\n')}\n`);
    return;
  }

  const m = week ? weekMaterial(store, week) : dayMaterial(store, { since: str(args, 'since') });
  if (bool(args, 'json')) return jsonOut(m);
  process.stdout.write(`${m.text}\n`);
}
