/**
 * Step bodies a union merge wove together, taken back out of git.
 *
 * A branch still on dolly 1.0 (store v8) appends its step bodies to steps.md;
 * the branch it is merged into has moved them into steps.jsonl (v10) and only
 * renders steps.md. git's union keeps both sides' lines but weaves the two
 * blocks into each other — carol's detail inside bob's markers — and nothing
 * in the woven file says which line was whose. dolly holds such a file (it
 * never renders over text its record lacks) and asks a person to rebuild it.
 *
 * The merge's parents hold each side's steps.md as it was written, whole. So,
 * for a held rendering only, the parents of the merge that made it are read
 * (`MERGE_HEAD` while the merge is uncommitted; the newest merges that touched
 * the file once it is committed, a few deep), parsed with the same strict
 * parser the v10 migration uses, and every whole block the record does not
 * have becomes the record the drift import would write: deterministic, so two
 * teammates who each repair the same merge write the same lines.
 *
 * All or nothing: the records are kept only if, with them, every line of the
 * held file is accounted for. Otherwise nothing is written and the file stays
 * held and reported as before. Outside a repo, in a shallow clone without the
 * parent, or when git does not answer, there is simply no recovery.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readTextOr } from './fsx.js';
import { fileAt, mergeHead, mergesTouching, repoRoot } from './git.js';
import { logFile } from './log.js';
import {
  COMPACTED_MD,
  blockKey,
  compactedMdFile,
  describe,
  importedRecord,
  order,
  parseStepsFile,
  readStepView,
  renderBlocks,
  stepsDrift,
  stepsMdFile,
  type StepBlock,
  type StepRecord,
} from './steplog.js';
import { STEP_ID } from './validate.js';

/** merges walked back through before giving up: an old branch merged a few times over */
const MERGES = 5;

export interface Recovery {
  /** to append to steps.jsonl, in this order */
  records: StepRecord[];
  /** the blocks recovered, by id */
  ids: string[];
  /** of those, the ones no log line names (kept: the merged file holds them) */
  unreferenced: string[];
  /** the merge commits (short) whose parents gave them */
  from: string[];
}

interface Found {
  block: StepBlock;
  file: string;
  named: boolean;
}

const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/**
 * The records that would account for everything a held steps rendering holds,
 * taken from the parents of the merge that wove it — or null. Reads git, never
 * writes; call it only for a task whose steps rendering is held.
 */
export function stepsRecovery(dir: string): Recovery | null {
  const drift = stepsDrift(dir);
  if (!drift?.stray.length) return null;
  const top = repoRoot(dir);
  if (!top) return null;
  const held = [...new Set(drift.stray.map((s) => s.file))].map((file) => {
    const abs = file === COMPACTED_MD ? compactedMdFile(dir) : stepsMdFile(dir);
    return {
      file,
      rel: path.relative(real(top), real(abs)).split(path.sep).join('/'),
      lines: new Set(readTextOr(abs).split('\n').map((l) => l.trimEnd())),
    };
  });
  const recorded = new Set(readStepView(dir).all.map(blockKey));
  const log = readTextOr(logFile(dir));
  const named = (id: string) => log.includes(`steps.md#${id}\``) || log.includes(`steps.compacted.md#${id}\``);

  // which merges: the one in progress first, then the newest committed ones
  const merges: { commit: string; parents: string[] }[] = [];
  const add = (m: { commit: string; parents: string[] }) => {
    if (merges.length < MERGES && !merges.some((x) => x.commit === m.commit)) merges.push(m);
  };
  const inProgress = mergeHead(top);
  if (inProgress) add({ commit: 'MERGE_HEAD', parents: ['HEAD', inProgress] });
  for (const h of held) for (const m of mergesTouching(top, h.rel, MERGES)) add(m);

  const found = new Map<string, Found>();
  const from: string[] = [];
  for (const { commit, parents } of merges) {
    for (const h of held) {
      for (const rev of parents) {
        const text = fileAt(top, rev, h.rel);
        if (text === null) continue;
        const p = parseStepsFile(text);
        // a parent that was itself woven is no better than the file
        if (p.problems.length) continue;
        for (const b of p.blocks) {
          const block = describe(b.kind, b.id, b.text);
          const k = blockKey(block);
          if (recorded.has(k) || found.has(k) || !STEP_ID.test(b.id)) continue;
          // only what the merge brought into this file: a block whose lines
          // are not all in it was removed since, or never merged here
          const lines = renderBlocks('', [block]).split('\n').filter((l) => l.trim());
          if (!lines.every((l) => h.lines.has(l.trimEnd()))) continue;
          found.set(k, { block, file: h.file, named: named(b.id) });
        }
      }
    }
    from.push(commit === 'MERGE_HEAD' ? commit : commit.slice(0, 7));
    // the blocks a log line names first: an unnamed one is taken only when
    // the held file cannot be accounted for without it
    const all = [...found.values()];
    for (const pick of [all.filter((f) => f.named), all]) {
      if (!pick.length) continue;
      const records = recordsOf(pick);
      const after = stepsDrift(dir, records);
      if (after && !after.stray.length) {
        return {
          records,
          ids: pick.map((f) => f.block.id),
          unreferenced: pick.filter((f) => !f.named).map((f) => f.block.id),
          from,
        };
      }
    }
  }
  return null;
}

/** the drift import's records for these blocks, in render order — the same lines on every machine */
function recordsOf(found: Found[]): StepRecord[] {
  const sorted = [...found].sort((a, b) => order(a.block, b.block));
  const records = sorted.map((f) => importedRecord(f.block, f.file));
  const moved = sorted.filter((f) => f.file === COMPACTED_MD);
  if (moved.length) {
    // stamped from the blocks, not the clock: two repairs write one line
    const at = moved.map((f) => f.block.at).sort().pop() ?? '';
    records.push({ v: 1, kind: 'moved', at, by: '', covers: moved.map((f) => f.block.id), from: COMPACTED_MD });
  }
  return records;
}
