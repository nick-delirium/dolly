import { readTextOr, writeText } from './fsx.js';
import { appendToSection, getSection, sectionNames, setSection, TBD_LINE } from './md.js';
import type { Store } from './store.js';
import type { Task } from './types.js';
import { createTask, planFile, saveTask, setStatus, touch, updateSpec } from './task.js';
import { forStore } from './redact.js';
import { nowIso, shortStamp } from './time.js';


const PROMPTS: Record<string, string> = {
  Problem: 'What hurts today? Who feels it? Evidence (bug, metric, quote).',
  Goal: 'One paragraph: what is true after this ships.',
  Scope: 'In: things this change touches. Out: things it explicitly does not.',
  'Success Criteria': 'Checkable statements. Each must be verifiable by a human or a test.',
  Changes: 'Files, modules, schemas, configs, migrations. Guesses fine — mark them.',
  Risks: 'What can break, what is uncertain, what needs a fallback.',
  'Test Plan': 'Unit / integration / manual. Name the cases, not the framework.',
  'Open Questions': 'Anything blocking. Check the box once answered, log answer in Q&A.',
};

function seedFor(name: string): string {
  if (name === 'Scope') return '**In:**\n\n- _TBD_\n\n**Out:**\n\n- _TBD_';
  if (name === 'Success Criteria') return '- [ ] _TBD_';
  if (name === 'Open Questions') return '- [ ] _TBD_';
  return '_TBD_';
}

export function renderPlanTemplate(store: Store, title: string, brief: string): string {
  const out: string[] = [
    `<!-- dolly plan · created ${nowIso()} · @${store.user} -->`,
    `# Plan — ${title}`,
    '',
    '> Interview record. Every section below must be answered before `dolly plan finalize`.',
    `> Gate: \`dolly plan check\` fails while a section is empty, junk or still \`_TBD_\`, the criteria hold no \`- [ ]\` statement, or an Open Question is unchecked.`,
    '',
    '## Brief',
    '',
    brief.trim() || '_TBD_',
    '',
  ];
  for (const name of store.config.planSections) {
    out.push(`## ${name}`, '', `<!-- ask: ${PROMPTS[name] ?? 'Fill this in.'} -->`, '', seedFor(name), '');
  }
  out.push('## Q&A', '', '_none yet_', '');
  return out.join('\n');
}

export function startPlan(store: Store, title: string, brief: string): Task {
  brief = forStore(store, brief);
  const task = createTask(store, {
    title,
    status: 'planning',
    specShort: '_planning in progress — see `context/plan.md`_',
    specFull: `# ${title}\n\n_Spec is being written by the planning interview. See \`plan.md\`._`,
  });
  writeText(planFile(task.dir), renderPlanTemplate(store, title, brief));
  return task;
}

export function readPlan(task: Task): string {
  return readTextOr(planFile(task.dir));
}

export function setPlanSection(store: Store, task: Task, section: string, text: string): void {
  const src = readPlan(task);
  if (!src) throw new Error(`no plan for task ${task.meta.id} — run \`dolly plan start\` first`);
  const known = sectionNames(src);
  const match = known.find((n) => n.toLowerCase() === section.toLowerCase());
  const next = setSection(src, match ?? section, forStore(store, text.trim()));
  writeText(planFile(task.dir), next, { durable: true });
  touch(task, store.user);
  saveTask(task);
}

export function addPlanQA(store: Store, task: Task, question: string, answer: string): void {
  const src = readPlan(task);
  if (!src) throw new Error(`no plan for task ${task.meta.id}`);
  const entry = [`**Q (${shortStamp()}):** ${forStore(store, question.trim())}`, '', `**A:** ${forStore(store, answer.trim())}`].join('\n');
  writeText(planFile(task.dir), appendToSection(src, 'Q&A', entry), { durable: true });
  touch(task, store.user);
  saveTask(task);
}

export interface PlanCheck {
  ok: boolean;
  missing: string[];
  openQuestions: string[];
  prompts: Record<string, string>;
}

/** a placeholder an answer must not still hold: `_TBD_`, `TBD.`, `(tbd)`, `???` */
const TBD_TOKEN = /(^|[^\p{L}\p{N}])tbd([^\p{L}\p{N}]|$)|^\s*[-*]?\s*\?+\s*$/imu;
/** a word that answers something: three letters, and not a stand-in for an answer */
const REAL_WORD = /\p{L}{3,}/gu;
const NOT_AN_ANSWER = new Set(['tbd', 'tba', 'todo', 'xxx', 'fixme', 'placeholder', 'lorem', 'ipsum']);
/** the only way to say "no open questions": the whole section, nothing else */
const NO_QUESTIONS = /^_?\s*(none|no open questions|n\/a)\s*\.?\s*_?$/i;
const UNCHECKED = /^\s*[-*]\s*\[\s?\]\s*(.*)$/;
const CHECKED = /^\s*[-*]\s*\[[xX]\]\s*(.*)$/;

function withoutComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

function realWords(text: string): string[] {
  return (text.match(REAL_WORD) ?? []).filter((w) => !NOT_AN_ANSWER.has(w.toLowerCase()));
}

/**
 * Why a section is not answered yet, or null. Strict on purpose: `.`, a lone
 * `- [ ] -`, `N/A`, or one real line next to a leftover `_TBD_` all passed the
 * old "every line is TBD" test, and finalize turned them into a spec.
 */
function unanswered(name: string, text: string | null): string | null {
  const body = withoutComments(text ?? '').trim();
  if (!body) return 'empty';
  if (TBD_TOKEN.test(body)) return 'still holds a TBD';
  if (!realWords(body).length) return 'no real answer';
  if (name === 'Success Criteria') {
    const items = body.split('\n').map((l) => UNCHECKED.exec(l) ?? CHECKED.exec(l)).filter((m) => m !== null);
    if (!items.some((m) => realWords(m![1]).length)) return 'no checkbox criterion (`- [ ] <checkable statement>`)';
  }
  return null;
}

export function checkPlan(store: Store, task: Task): PlanCheck {
  const src = readPlan(task);
  const missing: string[] = [];
  const openQuestions: string[] = [];
  if (!src) {
    return {
      ok: false,
      missing: ['(no plan file)'],
      openQuestions: [],
      prompts: PROMPTS,
    };
  }
  for (const name of store.config.planSections) {
    const body = getSection(src, name);
    // "none" is the one complete answer an Open Questions section may give
    if (name === 'Open Questions' && NO_QUESTIONS.test(withoutComments(body ?? '').trim())) continue;
    if (unanswered(name, body)) missing.push(name);
  }
  const oq = withoutComments(getSection(src, 'Open Questions') ?? '').trim();
  // an unchecked question blocks unless the WHOLE section says there are none:
  // a stray `n/a` line next to one once voided the check
  if (!NO_QUESTIONS.test(oq)) {
    for (const line of oq.split('\n')) {
      const m = UNCHECKED.exec(line);
      if (m && !TBD_TOKEN.test(m[1])) openQuestions.push(m[1].trim() || '(empty question)');
    }
  }
  return {
    ok: missing.length === 0 && openQuestions.length === 0,
    missing,
    openQuestions,
    prompts: PROMPTS,
  };
}

export interface FinalizeOpts {
  short?: string;
  full?: string;
  force?: boolean;
  nextStatus?: string;
}

/** Turn a completed plan into the task's spec, then move it out of planning. */
export function finalizePlan(store: Store, task: Task, opts: FinalizeOpts = {}): PlanCheck {
  const check = checkPlan(store, task);
  if (!check.ok && !opts.force) return check;
  // a store with its own statuses may have no `todo`: its first status is the backlog
  const next = opts.nextStatus ?? (store.config.statuses.includes('todo') ? 'todo' : store.config.statuses[0]);
  // before any write: an unknown status refused after the spec was rewritten
  // left a finalized spec on a task still in planning
  if (!store.config.statuses.includes(next)) {
    throw new Error(`unknown status "${next}" — allowed: ${store.config.statuses.join(', ')}`);
  }

  const src = readPlan(task);
  const full = opts.full?.trim() || composeSpec(store, task, src);
  const short = opts.short?.trim() || composeShort(src);
  const crit = extractCriteria(src);

  updateSpec(store, task, {
    full,
    short,
    criteria: crit.length ? crit : undefined,
    // the interview's list is the one the task is built against; what it
    // drops is logged by name
    replaceCriteria: true,
    reason: 'planning finished — spec derived from plan.md',
  });

  // the move out of planning is logged like any other: a heading in the Log
  // said "Status → todo" where every reader of the log looks for `status a → b`
  const gaps = [...check.missing, ...check.openQuestions.map((q) => `open: ${q}`)];
  setStatus(
    store,
    task,
    next,
    `Plan finalized${check.ok ? '' : ` with --force over ${gaps.length} gap(s): ${gaps.join('; ').slice(0, 300)}`} — \`context/plan.md\`.`,
  );
  return { ...check, ok: true };
}

function stripAsks(text: string): string {
  return text
    .split('\n')
    .filter((l) => !/^<!--\s*ask:/.test(l.trim()))
    .join('\n')
    .trim();
}

function composeSpec(store: Store, task: Task, plan: string): string {
  const out: string[] = [`# ${task.meta.title}`, ''];
  for (const name of store.config.planSections) {
    if (name === 'Open Questions') continue;
    const body = stripAsks(getSection(plan, name) ?? '');
    if (!body) continue;
    out.push(`## ${name}`, '', body, '');
  }
  const oq = stripAsks(getSection(plan, 'Open Questions') ?? '');
  if (oq && !/^_?\s*none/i.test(oq)) out.push('## Open Questions', '', oq, '');
  const qa = stripAsks(getSection(plan, 'Q&A') ?? '');
  if (qa && !/^_none yet_$/.test(qa)) out.push('## Decisions (from planning Q&A)', '', qa, '');
  return out.join('\n').trim();
}

function composeShort(plan: string): string {
  const goal = stripAsks(getSection(plan, 'Goal') ?? '');
  const problem = stripAsks(getSection(plan, 'Problem') ?? '');
  const base = (goal || problem).split('\n').slice(0, 6).join('\n').trim();
  const scope = stripAsks(getSection(plan, 'Scope') ?? '');
  const outOf = /\*\*Out:?\*\*\s*([\s\S]*)$/i.exec(scope)?.[1]?.trim();
  const lines = [base || '_see full spec_'];
  if (outOf && realWords(withoutComments(outOf)).length) {
    const items = outOf
      .split('\n')
      .map((l) => l.replace(/^[-*]\s*/, '').trim())
      .filter((l) => l && !TBD_LINE.test(l));
    if (items.length) lines.push('', `Out of scope: ${items.join('; ')}.`);
  }
  lines.push('', 'Full spec: `context/spec.md` · plan: `context/plan.md`');
  return lines.join('\n');
}

function extractCriteria(plan: string): string[] {
  const sec = getSection(plan, 'Success Criteria') ?? '';
  return sec
    .split('\n')
    .map((l) => /^[-*]\s*(\[[ xX]\]\s*)?(.+)$/.exec(l.trim())?.[2]?.trim() ?? '')
    .filter((l) => l && !TBD_LINE.test(l));
}

export { PROMPTS as PLAN_PROMPTS };
