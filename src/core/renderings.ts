/**
 * Keeping the renderings in step with their records — and never letting a
 * re-render erase work.
 *
 * task.md is rendered from log.jsonl, steps.md and steps.compacted.md from
 * steps.jsonl. After a merge they lag (git merged the renderings as a union
 * too) and are simply rendered again. But a rendering can also hold work its
 * record never saw: a branch on an older dolly kept writing task.md or
 * steps.md directly, and the merge brought that text in. Overwriting it would
 * delete a teammate's steps with no trace. So before any re-render:
 *  - every line of the rendering is checked against everything the record
 *    ever contained (not just the latest rendering — a spec both sides edited
 *    leaves both versions' lines in a union);
 *  - whole log entries / whole step blocks the record lacks are IMPORTED as
 *    new records (append-only, attributed as written);
 *  - anything else is REPORTED, and that rendering is left exactly as it is
 *    until a person records the text properly (then deleting the file
 *    re-renders it).
 */
import path from 'node:path';
import { exists, readTextOr, rmrf, writeText } from './fsx.js';
import {
  CHECKBOX,
  EVENT_VERSION,
  appendEvent,
  fold,
  hasEventLog,
  nextClock,
  readEventsReport,
  renderTaskMd,
  type TaskEvent,
} from './log.js';
import { getSection, parseFrontmatter } from './md.js';
import {
  appendStepRecord,
  compactedMdFile,
  importedRecord,
  readStepView,
  renderCompactedMd,
  stepRefs,
  stepsDrift,
  writeStepRenderings,
  type StepsDrift,
} from './steplog.js';
import { stepsRecovery } from './recover.js';
import { nowIso } from './time.js';

export interface TaskMdDrift {
  /** task.md differs from what the log renders */
  stale: boolean;
  /** whole Log entries task.md holds that the log does not */
  entries: string[];
  /** other lines task.md holds that the log does not */
  stray: { line: number; text: string }[];
}

/** a line as compared: trailing space, box state and where a ref points do not matter */
function norm(line: string): string {
  let l = line.trimEnd();
  const m = CHECKBOX.exec(l);
  if (m) l = `${m[1]} ${m[3]}${m[4]}`;
  return l.replace(/steps\.compacted\.md#/g, 'steps.md#');
}

const ENTRY = /^- `[^`]*`\s*@\S+?:/;

export function taskMdDrift(dir: string): TaskMdDrift | null {
  if (!hasEventLog(dir)) return null;
  const read = readEventsReport(dir);
  const f = fold(read.events, stepRefs(dir));
  if (!f) return null;
  const want = renderTaskMd(f.meta, f.body);
  const file = path.join(dir, 'task.md');
  if (!exists(file)) return { stale: true, entries: [], stray: [] };
  const have = readTextOr(file);
  if (have === want) return { stale: false, entries: [], stray: [] };

  const known = new Set<string>();
  const learn = (t: string | undefined) => {
    if (t) for (const l of t.split('\n')) known.add(norm(l));
  };
  learn(want);
  for (const e of read.events) {
    learn(e.base?.body);
    learn(e.body);
    learn(e.lead);
    learn(e.log);
    for (const v of Object.values(e.sec ?? {})) learn(v);
    // an appended criterion a later event dropped is in no section text: the
    // last rendering still showing it is not a teammate's stray line
    for (const op of e.crit ?? []) if ('add' in op) learn(`- [ ] ${op.add}`);
  }

  // the body only: frontmatter and the header block are rendered from meta
  const { body } = parseFrontmatter(have);
  const offset = have.length - body.length;
  const firstLine = have.slice(0, offset).split('\n').length;
  const lines = body.split('\n');
  const logLines = new Set<number>();
  const logText = getSection(body, 'Log');
  if (logText !== null) {
    const head = lines.findIndex((l) => /^##[ \t]+Log[ \t]*$/i.test(l));
    for (let i = head + 1; i < lines.length && !/^## /.test(lines[i]); i++) logLines.add(i);
  }
  let inHeader = false;
  const unknown: number[] = [];
  lines.forEach((l, i) => {
    if (/^<!-- dolly:header -->\s*$/.test(l)) inHeader = true;
    const skip = inHeader;
    if (/^<!-- \/dolly:header -->\s*$/.test(l)) inHeader = false;
    if (skip || !l.trim() || known.has(norm(l))) return;
    unknown.push(i);
  });

  const out: TaskMdDrift = { stale: true, entries: [], stray: [] };
  // unknown lines that make up whole Log entries can be taken in as they are
  const taken = new Set<number>();
  for (const i of unknown) {
    if (!logLines.has(i) || !ENTRY.test(lines[i])) continue;
    let j = i + 1;
    while (j < lines.length && logLines.has(j) && /^\s+\S/.test(lines[j])) j++;
    out.entries.push(lines.slice(i, j).join('\n'));
    for (let k = i; k < j; k++) taken.add(k);
  }
  for (const i of unknown) if (!taken.has(i)) out.stray.push({ line: firstLine + i, text: lines[i] });
  return out;
}

/**
 * Write task.md from its log — unless task.md holds text the log never did
 * (see {@link taskMdDrift}): then it is left as it is, for a person, and false
 * comes back. The event that prompted the render is already in the log.
 */
export function writeTaskRendering(dir: string): boolean {
  const td = taskMdDrift(dir);
  if (!td?.stale) return true;
  if (td.stray.length || td.entries.length) return false;
  const f = fold(readEventsReport(dir).events, stepRefs(dir));
  if (f) writeText(path.join(dir, 'task.md'), renderTaskMd(f.meta, f.body));
  return true;
}

/** a log entry that recorded a step (not a status move, spec bump or note) */
function isStepEntry(entry: string): boolean {
  const text = entry.replace(ENTRY, '').trim();
  return !/^status \S+ (→ \S+|\(unchanged\))/.test(text) && !/^spec → v\d+/.test(text) && !/^(retitled|short spec|criteria)\b/.test(text);
}

export interface RepairReport {
  /** what was done, one line each */
  done: string[];
  /** what was left alone and why — a person has to look */
  held: string[];
}

/**
 * Bring a task's renderings in line with its records: import what only a
 * rendering holds, re-render what merely lags, and leave alone (reporting it)
 * a rendering holding text that cannot be imported whole. Writes; the caller
 * holds the store lock.
 *
 * `recover`: a steps rendering that would be held is first looked up in git
 * (core/recover.ts) — the step bodies a merge wove together, whole, from the
 * merge's parents. Reads git, so only for a file already held, and never from
 * a hook.
 */
export function repairRenderings(dir: string, by: string, dryRun = false, opts: { recover?: boolean } = {}): RepairReport {
  const rep: RepairReport = { done: [], held: [] };
  const name = path.basename(dir);

  let sd: StepsDrift | null = stepsDrift(dir);
  let recovered = false;
  if (opts.recover && sd?.stale && sd.stray.length) {
    const r = stepsRecovery(dir);
    if (r) {
      const files = [...new Set(r.records.flatMap((x) => (x.kind === 'step' || x.kind === 'rollup') && x.from ? [x.from] : []))].join(', ');
      rep.done.push(
        `${name}: recovered ${r.ids.length} step block(s) a merge wove into ${files}, whole, from the merge's parents in git (${r.from.join(', ')}): ${r.ids.join(', ')}` +
          (r.unreferenced.length ? ` — named by no log line: ${r.unreferenced.join(', ')}; kept, because the merged file holds ${r.unreferenced.length === 1 ? 'it' : 'them'}` : ''),
      );
      if (!dryRun) for (const rec of r.records) appendStepRecord(dir, rec);
      sd = dryRun ? stepsDrift(dir, r.records) : stepsDrift(dir);
      recovered = true;
    }
  }
  if (sd?.stale) {
    if (sd.stray.length) {
      const s = sd.stray[0];
      rep.held.push(
        `${name}: context/${s.file} holds ${sd.stray.length} line(s) steps.jsonl does not (line ${s.line}: "${clip(s.text)}") — ` +
          'left as is; record that text with `dolly step`, then delete the file to re-render it',
      );
    } else {
      if (sd.importable.length) {
        rep.done.push(`${name}: imported ${sd.importable.length} step block(s) a merge brought into ${[...new Set(sd.importable.map((x) => x.file))].join(', ')}`);
        if (!dryRun) {
          for (const x of sd.importable) appendStepRecord(dir, importedRecord(x.block, x.file));
          const moved = sd.importable.filter((x) => x.compacted).map((x) => x.block.id);
          if (moved.length) appendStepRecord(dir, { v: 1, kind: 'moved', at: nowIso(), by, covers: moved, from: 'steps.compacted.md' });
        }
      } else if (!recovered) {
        rep.done.push(`${name}: steps.md re-rendered from steps.jsonl`);
      }
      if (!dryRun) {
        writeStepRenderings(dir); // everything is in the record now, so it renders
        // a compacted file whose every block the record holds live is a
        // rendering of nothing
        if (renderCompactedMd(readStepView(dir)) === null && exists(compactedMdFile(dir))) rmrf(compactedMdFile(dir));
      }
    }
  }

  const td = taskMdDrift(dir);
  if (td?.stale) {
    if (td.stray.length) {
      const s = td.stray[0];
      rep.held.push(
        `${name}: task.md holds ${td.stray.length} line(s) log.jsonl does not (line ${s.line}: "${clip(s.text)}") — ` +
          'left as is; record that text with dolly (`dolly step`, `dolly spec`), then delete task.md to re-render it',
      );
      return rep;
    }
    if (td.entries.length) rep.done.push(`${name}: imported ${td.entries.length} log entr${td.entries.length === 1 ? 'y' : 'ies'} a merge brought into task.md`);
    else rep.done.push(`${name}: task.md re-rendered from log.jsonl`);
    if (dryRun) return rep;
    if (td.entries.length) {
      const read = readEventsReport(dir);
      const steps = td.entries.filter(isStepEntry).length;
      const e: TaskEvent = { v: EVENT_VERSION as 2, at: nowIso(), by, c: nextClock(read.events), log: `\n${td.entries.join('\n')}` };
      if (steps) e.inc = { steps };
      appendEvent(dir, e);
    }
    const f = fold(readEventsReport(dir).events, stepRefs(dir));
    if (f) writeText(path.join(dir, 'task.md'), renderTaskMd(f.meta, f.body));
  }
  return rep;
}

/** does this task need {@link repairRenderings}, and can it act without a person? */
export function renderingState(dir: string): { actionable: boolean; held: boolean } {
  const sd = stepsDrift(dir);
  const td = taskMdDrift(dir);
  const sHeld = Boolean(sd?.stale && sd.stray.length);
  const tHeld = Boolean(td?.stale && td.stray.length);
  return {
    actionable: Boolean((sd?.stale && !sHeld) || (td?.stale && !tHeld)),
    held: sHeld || tHeld,
  };
}

const clip = (s: string) => (s.length > 60 ? `${s.slice(0, 59)}…` : s);
