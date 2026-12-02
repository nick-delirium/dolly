/**
 * Everything wrong with a store that dolly can see, as data.
 *
 * Reads never stop on a damaged line or task (see validate.ts); they skip it.
 * This is where the skipped things are listed — for `dolly doctor`, and for
 * any test or command that has to know the store is whole. Read-only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { exists, readTextOr } from './fsx.js';
import { fold, hasEventLog, readEventsReport } from './log.js';
import { setBlock } from './md.js';
import { taskMdDrift } from './renderings.js';
import { compactedMdFile, hasStepLog, parseStepsFile, readStepRecords, readStepView, stepsDrift, stepsMdFile } from './steplog.js';
import { readTaskDir, type Store } from './store.js';
import type { Task } from './types.js';
import { CONFLICT_MARKER, readSpecDoc, specFile } from './task.js';

export interface StoreProblem {
  /** error: something is unreadable or will be refused; warning: skipped or lagging */
  severity: 'error' | 'warning';
  code: string;
  /** store-relative path, e.g. `tasks/abcd2345-x/log.jsonl` */
  file: string;
  /** 1-based, when one line is at fault */
  line?: number;
  message: string;
}

/** what is wrong with one task directory; empty when nothing is */
export function taskProblems(store: Store, dir: string): StoreProblem[] {
  const rel = path.relative(store.root, dir);
  const out: StoreProblem[] = [];
  const at = (file: string) => path.join(rel, file);

  if (hasEventLog(dir)) {
    const r = readEventsReport(dir);
    for (const p of r.problems) {
      out.push({ severity: p.code === 'no-base' ? 'error' : 'warning', code: p.code, file: at('log.jsonl'), line: p.line, message: p.message });
    }
    if (r.events.length) {
      const f = fold(r.events);
      try {
        if (f) setBlock(f.body, 'header', '');
      } catch (err) {
        out.push({ severity: 'error', code: 'header-markers', file: at('task.md'), message: `${(err as Error).message} — writes to this task are refused` });
      }
    }
  }
  let task: Task | null = null;
  try {
    task = readTaskDir(dir, rel);
    if (!task) out.push({ severity: 'error', code: 'unreadable', file: rel, message: 'no log.jsonl and no task.md' });
  } catch (err) {
    out.push({ severity: 'error', code: 'unreadable', file: rel, message: (err as Error).message });
  }
  if (task) {
    if (!store.config.statuses.includes(task.meta.status)) {
      out.push({ severity: 'warning', code: 'unknown-status', file: at('task.md'), message: `status "${task.meta.status}" is not one of config.json's statuses` });
    }
    if (path.basename(dir) !== `${task.meta.id}-${task.meta.slug}`) {
      out.push({ severity: 'warning', code: 'dir-name', file: rel, message: `directory name does not match ${task.meta.id}-${task.meta.slug}` });
    }
    const doc = readSpecDoc(dir);
    if (doc && doc.version > task.meta.spec_version) {
      out.push({ severity: 'warning', code: 'spec-ahead', file: at('context/spec.md'), message: `spec.md is at v${doc.version}, the log at v${task.meta.spec_version} (a bump interrupted before its event landed) — the next bump takes v${doc.version + 1}` });
    }
  }
  const spec = readTextOr(specFile(dir));
  const conflict = CONFLICT_MARKER.exec(spec);
  if (conflict) {
    out.push({
      severity: 'error',
      code: 'conflict-markers',
      file: at('context/spec.md'),
      line: spec.slice(0, conflict.index).split('\n').length,
      message: 'an unresolved merge conflict — spec bumps are refused until it is resolved',
    });
  }

  if (hasStepLog(dir)) {
    for (const p of readStepRecords(dir).problems) out.push({ severity: 'warning', code: p.code, file: at(p.file), line: p.line, message: p.message });
    if (task) {
      // the body is written before its log line: a crash between leaves this
      const v = readStepView(dir);
      for (const b of v.all) {
        if (!v.dropped.has(b.id) && !task.body.includes(`#${b.id}\``)) {
          out.push({ severity: 'warning', code: 'orphan-step', file: at('context/steps.jsonl'), message: `${b.kind} ${b.id} has no line in the log (a write interrupted between the two?) — its body is safe` });
        }
      }
    }
    const d = stepsDrift(dir);
    if (d?.stale) {
      for (const s of d.stray) out.push({ severity: 'error', code: 'steps-stray', file: at(`context/${s.file}`), line: s.line, message: `text steps.jsonl does not hold: "${s.text.slice(0, 80)}" — not rendered over` });
      for (const x of d.importable) out.push({ severity: 'warning', code: 'steps-unimported', file: at(`context/${x.file}`), message: `block ${x.block.id} is not in steps.jsonl yet — the next command imports it` });
      if (!d.stray.length && !d.importable.length) out.push({ severity: 'warning', code: 'steps-stale', file: at('context/steps.md'), message: 'lags steps.jsonl — the next command re-renders it' });
    }
  } else {
    for (const file of [stepsMdFile(dir), compactedMdFile(dir)]) {
      if (!exists(file)) continue;
      const p = parseStepsFile(readTextOr(file));
      for (const why of p.problems) {
        out.push({ severity: 'error', code: 'steps-woven', file: at(`context/${path.basename(file)}`), message: `${why} — \`dolly migrate\` will not import it until it is fixed by hand` });
      }
    }
  }
  const td = taskMdDrift(dir);
  if (td?.stale) {
    for (const s of td.stray) out.push({ severity: 'error', code: 'task-stray', file: at('task.md'), line: s.line, message: `text log.jsonl does not hold: "${s.text.slice(0, 80)}" — not rendered over` });
    if (td.entries.length) out.push({ severity: 'warning', code: 'task-unimported', file: at('task.md'), message: `${td.entries.length} log entr${td.entries.length === 1 ? 'y' : 'ies'} not in log.jsonl yet — the next command imports them` });
    if (!td.stray.length && !td.entries.length) out.push({ severity: 'warning', code: 'task-stale', file: at('task.md'), message: 'lags log.jsonl — the next command re-renders it' });
  }
  return out;
}

/** every problem in the store, task by task, plus the ones between tasks */
export function storeProblems(store: Store): StoreProblem[] {
  const out: StoreProblem[] = [];
  const ids = new Map<string, string[]>();
  for (const d of store.taskDirs()) {
    out.push(...taskProblems(store, d.dir));
    try {
      const t = readTaskDir(d.dir, d.rel);
      if (t) ids.set(t.meta.id, [...(ids.get(t.meta.id) ?? []), d.rel]);
    } catch {
      /* reported above */
    }
  }
  for (const [id, dirs] of ids) {
    if (dirs.length > 1) out.push({ severity: 'error', code: 'duplicate-id', file: dirs[0], message: `id ${id} is used by ${dirs.join(', ')}` });
  }
  const lock = path.join(store.root, '.local', 'write.lock');
  try {
    const age = Date.now() - fs.statSync(lock).mtimeMs;
    if (age > 120_000) out.push({ severity: 'warning', code: 'old-lock', file: '.local/write.lock', message: `held for ${Math.round(age / 1000)}s — delete it if no dolly is running` });
  } catch {
    /* no lock */
  }
  return out;
}
