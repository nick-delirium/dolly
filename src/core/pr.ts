/**
 * A task as a pull-request description, from the store alone — no network, no
 * model. The store already holds what a reviewer asks first: what this is
 * for (the short spec), how to tell it works (the criteria, ticked), what
 * was done and decided (the step log), what it touched, and how to check it
 * (the note left at hand-over).
 *
 * A PR description leaves the machine, so it is built for that:
 *  - only committed store text: a `--private` step's body lives in
 *    `.local/private/` and is never read here; its log line says only that a
 *    private note exists, and that is not carried either;
 *  - auto-logged and imported turns are counted, not listed — they are lifted
 *    from a transcript, and a reviewer wants outcomes;
 *  - `@handle`s outside code become code: GitHub notifies every name a PR
 *    body mentions, and a step log is full of handles;
 *  - the finished body is scrubbed again (secrets, home paths) and stripped of
 *    terminal escapes, however clean the store text it came from.
 */
import fs from 'node:fs';
import path from 'node:path';
import { exists } from './fsx.js';
import { aliasMap } from './identity.js';
import { TBD_LINE } from './md.js';
import { scrubText } from './redact.js';
import { filesOfTask, parseLog, type LogEntry } from './related.js';
import { compactStep, printable, printableLine } from './render.js';
import type { Store } from './store.js';
import { criteria, criteriaList, handoffNote, planFile, shortSpec, specFile, stepEntries, stepsFile } from './task.js';
import type { Task } from './types.js';

export interface PrEntry {
  at: string;
  by: string;
  kind: 'step' | 'spec';
  text: string;
  /** step block id, when the step has a body */
  ref?: string;
}

export interface PrDraft {
  id: string;
  title: string;
  status: string;
  body: string;
  criteria: { text: string; checked: boolean }[];
  /** hand-written steps and spec changes, oldest first */
  entries: PrEntry[];
  /** auto-logged or imported turns, counted and left out */
  autoLogged: number;
  files: string[];
  validation: string | null;
  /** store-relative paths to the task's files; null when the store is not in the repo */
  links: { task: string; spec?: string; steps?: string; plan?: string } | null;
}

/** newest entries listed; older ones are counted with a pointer to task.md */
const MAX_ENTRIES = 30;
const MAX_FILES = 40;
/** the latest hand-written step body, inside a collapsed block */
const MAX_NOTES = 3000;
/** GitHub's own limit is 65,536 characters */
const MAX_BODY = 60_000;

const MENTION = /(^|[^\w`/])@([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\/[A-Za-z0-9_.-]+)?)/g;

/** `@alice` → `` `@alice` `` outside code: a mention notifies its owner, code does not */
function noMentions(text: string): string {
  const inline = (s: string) =>
    s
      .split(/(`[^`\n]*`)/)
      .map((part, i) => (i % 2 ? part : part.replace(MENTION, '$1`@$2`')))
      .join('');
  return text
    .split(/(^```[\s\S]*?^```[^\n]*$)/m)
    .map((part, i) => (i % 2 ? part : inline(part)))
    .join('');
}

/** store text as it goes into the description: no escapes, no mentions */
function clean(text: string): string {
  return noMentions(printable(text));
}

function day(at: string): string {
  return /^\d{4}-\d{2}-\d{2}/.exec(at)?.[0] ?? at;
}

function clipBytes(text: string, max: number): { text: string; cut: boolean } {
  if (Buffer.byteLength(text) <= max) return { text, cut: false };
  const lines = text.split('\n');
  const kept: string[] = [];
  let n = 0;
  for (const l of lines) {
    if (kept.length && n + Buffer.byteLength(l) + 1 > max) break;
    kept.push(l);
    n += Buffer.byteLength(l) + 1;
  }
  return { text: kept.join('\n'), cut: true };
}

/** bookkeeping the log records that says nothing about the work */
const BOOKKEEPING = /^rolled up steps\b/;

/** what `new` writes until someone fills it in: `_TBD — describe …_`, `- [ ] _TBD_` */
function placeholderOnly(text: string): boolean {
  return text
    .split('\n')
    .map((l) => l.trim().replace(/^[-*]\s+(\[.\]\s*)?/, ''))
    .filter(Boolean)
    .every((l) => /^_\s*(tbd|todo)\b/i.test(l) || TBD_LINE.test(l));
}

const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/**
 * Are this store's files in the repo a PR is opened from? A repo store or a
 * DOLLY_DIR inside the project is; a linked or global one never is — its
 * files are nobody else's to open, so a description must not point at them.
 */
export function storeInRepo(store: Store): boolean {
  if (store.kind === 'linked' || store.kind === 'global') return false;
  const rel = path.relative(real(store.project), real(store.root));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function prDraft(store: Store, task: Task): PrDraft {
  const m = task.meta;
  const aliases = aliasMap(store.config);
  const who = (h: string) => aliases.get(h) ?? h;

  const blocks = new Map(stepEntries(task.dir, { compacted: true }).map((b) => [b.id, b]));
  const isAuto = (e: LogEntry) => {
    const b = e.ref ? blocks.get(e.ref) : undefined;
    return Boolean(b && (b.source || /^- source: /m.test(b.text)));
  };
  const entries: PrEntry[] = [];
  let autoLogged = 0;
  for (const e of parseLog(task)) {
    if (e.kind === 'spec') entries.push({ at: e.at, by: who(e.user), kind: 'spec', text: e.text });
    else if (e.kind === 'step' && !BOOKKEEPING.test(e.text)) {
      if (isAuto(e)) autoLogged++;
      else entries.push({ at: e.at, by: who(e.user), kind: 'step', text: e.text, ...(e.ref ? { ref: e.ref } : {}) });
    }
  }

  const crit = criteriaList(task).map((c) => ({ text: c.text, checked: c.checked }));
  const files = filesOfTask(task);
  const validation = handoffNote(task, store.config.reviewStatus);
  const rel = (p: string) => path.relative(real(store.project), real(p)).split(path.sep).join('/');
  const links = storeInRepo(store)
    ? {
        task: rel(path.join(task.dir, 'task.md')),
        ...(exists(specFile(task.dir)) ? { spec: rel(specFile(task.dir)) } : {}),
        ...(exists(stepsFile(task.dir)) ? { steps: rel(stepsFile(task.dir)) } : {}),
        ...(exists(planFile(task.dir)) ? { plan: rel(planFile(task.dir)) } : {}),
      }
    : null;

  const out: string[] = [];
  const short = shortSpec(task).trim();
  if (m.status === 'planning') {
    out.push(`> **Still in planning** — no spec is finalized yet; the interview so far is in \`context/plan.md\`.`, '');
  }
  out.push(short && !placeholderOnly(short) ? clean(short) : '_No short spec recorded._');

  out.push('', '## Success criteria', '');
  if (crit.length) out.push(...crit.map((c) => `- [${c.checked ? 'x' : ' '}] ${clean(c.text)}`));
  else {
    // criteria written as prose rather than checkboxes are still the criteria
    const raw = criteria(task).trim();
    out.push(raw && !placeholderOnly(raw) ? clean(raw) : '_None recorded._');
  }

  out.push('', '## What was done', '');
  const listed = entries.slice(-MAX_ENTRIES);
  if (entries.length > listed.length) out.push(`_${entries.length - listed.length} earlier entries — \`task.md\`._`);
  for (const e of listed) {
    const text = clean(e.text).replace(/\s*\n\s*/g, ' ');
    // `spec → v2. why` reads as a heading of its own: **Spec v2:** why
    const spec = e.kind === 'spec' ? /^spec → (v\d+)\.?\s*(.*)$/.exec(text) : null;
    const line = spec ? `**Spec ${spec[1]}**${spec[2] ? `: ${spec[2]}` : ''}` : text;
    out.push(`- ${line} — \`@${e.by}\`, ${day(e.at)}`);
  }
  if (!entries.length) out.push(autoLogged ? '_No step was written by hand._' : '_No steps logged yet._');
  if (autoLogged) {
    out.push('', `_${autoLogged} auto-logged or imported turn${autoLogged === 1 ? '' : 's'} not listed — \`dolly context ${m.id}\` has them._`);
  }

  if (files.length) {
    out.push('', `## Files touched (${files.length})`, '');
    for (const f of files.slice(0, MAX_FILES)) out.push(`- \`${printableLine(f, 300)}\``);
    if (files.length > MAX_FILES) out.push(`- _+${files.length - MAX_FILES} more_`);
  }

  if (validation?.trim()) out.push('', '## How to verify', '', clean(validation.trim()));

  // the newest note someone wrote by hand: the decisions behind the change
  const latest = [...entries].reverse().find((e) => e.kind === 'step' && e.ref && blocks.has(e.ref));
  if (latest?.ref) {
    // the block's own heading and its `- task status:` / `- files:` lines are said above
    const body = compactStep(blocks.get(latest.ref)!.text.trim())
      .replace(/^## \d{4}[^\n]*\n+/, '')
      .replace(/^(?:- (?:task status|files|source):[^\n]*\n)+\n*/, '');
    const { text, cut } = clipBytes(clean(body), MAX_NOTES);
    if (text.trim()) {
      out.push(
        '',
        `<details><summary>Latest step notes (${printableLine(latest.ref, 60)})</summary>`,
        '',
        text.trim(),
        ...(cut ? ['', `_… cut here — whole in \`${links?.steps ?? 'context/steps.md'}\`._`] : []),
        '',
        '</details>',
      );
    }
  }

  const facts = `\`${m.status}\`, spec v${m.spec_version}, ${m.steps} step${m.steps === 1 ? '' : 's'}`;
  const dir = links ? path.posix.dirname(links.task) : '';
  const where = links
    ? `\`${dir}/\`: ${[links.task, links.spec, links.steps, links.plan]
        .filter((p): p is string => Boolean(p))
        .map((p) => `\`${path.posix.relative(dir, p)}\``)
        .join(' · ')}`
    : 'kept in a private store, not in this repo';
  out.push('', '---', '', `<sub>dolly task \`${m.id}\` (${facts}) — ${where}</sub>`);

  let body = scrubText(printable(out.join('\n')));
  if (body.length > MAX_BODY) body = `${body.slice(0, MAX_BODY).trimEnd()}\n\n_… cut to fit GitHub's limit — \`dolly pr ${m.id}\` locally has the rest._`;
  // the parts --json hands a script are held to the same standard as the body
  const safe = (s: string) => scrubText(printable(s));
  return {
    id: m.id,
    title: scrubText(printableLine(m.title, 256)),
    status: m.status,
    body,
    criteria: crit.map((c) => ({ ...c, text: safe(c.text) })),
    entries: entries.map((e) => ({ ...e, text: safe(e.text) })),
    autoLogged,
    files,
    validation: validation === null ? null : safe(validation),
    links,
  };
}
