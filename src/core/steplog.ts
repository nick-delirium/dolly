/**
 * `context/steps.jsonl`: the append-only record step bodies are rendered from.
 *
 * steps.md used to be the record itself, merged by git as a union. Union is
 * exact for whole lines that differ and wrong for a file of blocks whose
 * lines repeat: it collapses the lines both sides share (`""`,
 * `- files: none`) and weaves two sides' blocks around them — alice's detail
 * lands inside bob's block, and one user's step N made on two branches fuses
 * into one block with two headers. No conflict, no warning.
 *
 * Now every step and rollup is ONE JSON line, unique by construction (a new
 * id carries a random suffix), so the union of two sides is exactly both
 * sides. steps.md and steps.compacted.md are renderings of it: committed,
 * read by people and by `recall` (`path:line`), never parsed back, and
 * re-rendered when a merge leaves them behind — like task.md since v8.
 *
 *   head    the preamble of steps.md or steps.compacted.md, verbatim
 *   step    one step body (the block text, exactly as rendered) plus what
 *           readers query: id, n, at, by, status, files, source
 *   rollup  an agent-written rollup; `covers` = the ids it moves out of view
 *   moved   ids moved to steps.compacted.md without a rollup naming them (a
 *           task compacted before v10, imported by the migration)
 *   drop    ids superseded by a re-import (`reindex --rebuild`): no longer
 *           rendered, still in the record
 *
 * Rendering is a pure function of the records: blocks ordered by step number,
 * then time, then id — never by file order, which differs with the direction
 * a merge was made in.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { appendLine, exists, listFiles, readTextOr, writeText } from './fsx.js';
import { assertLocksHeld } from './lock.js';
import { blockMarkers } from './md.js';
import { STEP_ID, stepRecordProblem } from './validate.js';

export const STEPS_LOG = 'steps.jsonl';
export const STEPS_MD = 'steps.md';
export const COMPACTED_MD = 'steps.compacted.md';

const contextDir = (dir: string) => path.join(dir, 'context');
export const stepLogFile = (dir: string) => path.join(contextDir(dir), STEPS_LOG);
export const stepsMdFile = (dir: string) => path.join(contextDir(dir), STEPS_MD);
export const compactedMdFile = (dir: string) => path.join(contextDir(dir), COMPACTED_MD);

/** the task's steps live in steps.jsonl (store v10); otherwise steps.md is still the record */
export function hasStepLog(dir: string): boolean {
  return exists(stepLogFile(dir));
}

export type BlockKind = 'step' | 'rollup';

export interface StepRecord {
  v: 1;
  kind: 'head' | BlockKind | 'moved' | 'drop';
  at: string;
  by: string;
  /** head: which rendering it opens */
  file?: 'steps' | 'compacted';
  id?: string;
  n?: number;
  /** head: the preamble; step/rollup: the block's content */
  text?: string;
  status?: string;
  files?: string[];
  source?: string;
  /** rollup/moved: ids rendered into steps.compacted.md from now on */
  covers?: string[];
  /** drop: ids no longer rendered */
  ids?: string[];
  note?: string;
  /** set when a record was taken from a rendering a merge brought in */
  from?: string;
}

export interface StepBlock {
  kind: BlockKind;
  id: string;
  n: number;
  at: string;
  by: string;
  /** the content between the block's markers, as rendered */
  text: string;
  files: string[];
  status?: string;
  source?: string;
}

export interface StepProblem {
  file: string;
  line: number;
  code: string;
  message: string;
}

export interface StepView {
  /** read from steps.jsonl; false for a task the v10 migration has not reached */
  logged: boolean;
  heads: { steps?: string; compacted?: string };
  /** steps.md's blocks, in order */
  live: StepBlock[];
  /** steps.compacted.md's blocks, in order */
  compacted: StepBlock[];
  /** id → why it is no longer rendered */
  dropped: Map<string, string>;
  /** every block ever recorded, whatever became of it */
  all: StepBlock[];
  problems: StepProblem[];
}

/** where the task's step refs should point: what moved, what was dropped */
export interface StepRefs {
  compacted: Set<string>;
  dropped: Map<string, string>;
}

const pad = (n: number) => String(n).padStart(4, '0');
const NONCE_ALPHABET = '23456789bcdfghjkmnpqrstvwxyz';

/**
 * A step's block id: number, author, and a random suffix — `0013-alice~k3x9`.
 * The suffix is what keeps one person's step 13 made on two branches two
 * steps after the merge, with two refs that each name their own body. A bare
 * number still resolves (`compact.resolveStepId`).
 */
export function newStepId(n: number, user: string): string {
  let nonce = '';
  while (nonce.length < 4) {
    const b = crypto.randomBytes(1)[0];
    if (b >= 256 - (256 % NONCE_ALPHABET.length)) continue;
    nonce += NONCE_ALPHABET[b % NONCE_ALPHABET.length];
  }
  return `${pad(n)}-${user.replace(/[^A-Za-z0-9._-]+/g, '-')}~${nonce}`;
}

const HEADER = /^## (\d+) · (\S+) · @(\S+)/;

/** what a block's own text says about it: number, time, author, files */
export function describe(kind: BlockKind, id: string, text: string): StepBlock {
  const h = HEADER.exec(text.split('\n')[0] ?? '');
  const files = /^- files:\s*(.+)$/m.exec(text)?.[1] ?? '';
  return {
    kind,
    id,
    n: parseInt(id, 10) || (h ? parseInt(h[1], 10) : 0),
    at: h?.[2] ?? '',
    by: h?.[3] ?? '',
    text,
    files: /^none$/i.test(files.trim()) ? [] : [...files.matchAll(/`([^`]+)`/g)].map((m) => m[1]),
    status: /^- task status:\s*(\S+)/m.exec(text)?.[1],
    source: /^- source:\s*(.+)$/m.exec(text)?.[1]?.trim(),
  };
}

/** a block's identity: the same kind, id and text is the same step, whoever recorded it */
export const blockKey = (b: { kind: string; id: string; text: string }) => `${b.kind}\u0000${b.id}\u0000${b.text}`;

/** the order blocks are rendered in: number, time, kind, id, text — never file order */
export const order = (a: StepBlock, b: StepBlock) =>
  a.n - b.n || a.at.localeCompare(b.at) || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id) || a.text.localeCompare(b.text);

/* --------------------------------- reading -------------------------------- */

export function readStepRecords(dir: string): { records: StepRecord[]; problems: StepProblem[] } {
  const file = stepLogFile(dir);
  const raw = readTextOr(file);
  const lines = raw.split('\n');
  const records: StepRecord[] = [];
  const problems: StepProblem[] = [];
  const rel = path.join('context', STEPS_LOG);
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      const torn = i === lines.length - 1;
      problems.push({ file: rel, line: i + 1, code: torn ? 'torn-line' : 'bad-json', message: torn ? 'last line is cut short (a crashed write) — skipped' : 'not JSON — skipped' });
      return;
    }
    const why = stepRecordProblem(obj);
    if (why) {
      problems.push({ file: rel, line: i + 1, code: 'bad-record', message: `${why} — skipped` });
      return;
    }
    records.push(obj as StepRecord);
  });
  return { records, problems };
}

export function viewOf(records: StepRecord[], problems: StepProblem[] = []): StepView {
  const heads: { at: string; text: string; file: 'steps' | 'compacted' }[] = [];
  const blocks = new Map<string, StepBlock>();
  const covered = new Set<string>();
  const dropped = new Map<string, string>();
  for (const r of records) {
    if (r.kind === 'head') heads.push({ at: r.at, text: r.text!, file: r.file! });
    else if (r.kind === 'step' || r.kind === 'rollup') {
      const b: StepBlock = {
        kind: r.kind,
        id: r.id!,
        n: r.n!,
        at: r.at,
        by: r.by,
        text: ownLineSafe(r.text!.trim()),
        files: r.files ?? [],
        status: r.status,
        source: r.source,
      };
      // the same record twice (both branches imported one block, a union
      // that kept both copies) is one step
      const k = blockKey(b);
      if (!blocks.has(k)) blocks.set(k, b);
      for (const id of r.covers ?? []) covered.add(id);
    } else if (r.kind === 'moved') {
      for (const id of r.covers ?? []) covered.add(id);
    } else if (r.kind === 'drop') {
      for (const id of r.ids ?? []) dropped.set(id, r.note || 'superseded');
    }
  }
  const pick = (file: 'steps' | 'compacted') =>
    heads.filter((h) => h.file === file).sort((a, b) => a.at.localeCompare(b.at) || a.text.localeCompare(b.text))[0]?.text;
  const all = [...blocks.values()].sort(order);
  return {
    logged: true,
    heads: { steps: pick('steps'), compacted: pick('compacted') },
    live: all.filter((b) => !covered.has(b.id) && !dropped.has(b.id)),
    compacted: all.filter((b) => covered.has(b.id) && !dropped.has(b.id)),
    dropped,
    all,
    problems,
  };
}

/**
 * A task's steps as one view, whichever record holds them: steps.jsonl once
 * migrated, else steps.md + steps.compacted.md (+ the pre-0.2 per-file dir).
 */
export function readStepView(dir: string): StepView {
  if (hasStepLog(dir)) {
    const { records, problems } = readStepRecords(dir);
    return viewOf(records, problems);
  }
  return legacyView(dir);
}

/** steps.md / steps.compacted.md read as the record, the way v9 and older did */
function legacyView(dir: string): StepView {
  const live = looseBlocks(readTextOr(stepsMdFile(dir)));
  const compacted = looseBlocks(readTextOr(compactedMdFile(dir)));
  let all = [...compacted, ...live];
  if (!exists(stepsMdFile(dir)) && !compacted.length) {
    // pre-0.2 layout: context/steps/NNNN.md — still readable, never written
    const old = path.join(contextDir(dir), 'steps');
    all = listFiles(old)
      .filter((f) => /^\d+\.md$/.test(f))
      .map((f) => describe('step', f.replace(/\.md$/, ''), readTextOr(path.join(old, f))));
    return { logged: false, heads: {}, live: all, compacted: [], dropped: new Map(), all, problems: [] };
  }
  return { logged: false, heads: {}, live, compacted, dropped: new Map(), all, problems: [] };
}

/**
 * Every `<!-- dolly:step|rollup ID -->` block, in document order, duplicates
 * included — the tolerant reading v9 and older used, kept for unmigrated tasks.
 */
function looseBlocks(src: string): StepBlock[] {
  const out: StepBlock[] = [];
  const re = /<!--\s*dolly:(step|rollup)[ \t]+([^\s>]+)[ \t]*-->/g;
  for (const m of src.matchAll(re)) {
    const from = m.index! + m[0].length;
    const close = src.indexOf(`<!-- /dolly:${m[1]} ${m[2]} -->`, from);
    if (close === -1) continue;
    out.push(describe(m[1] as BlockKind, m[2], src.slice(from, close).trim()));
  }
  return out;
}

/**
 * Where the Log's `steps.md#id` refs should point. Cheap on purpose — every
 * task load asks: a log with no rollup and no drop is not parsed at all.
 */
export function stepRefs(dir: string): StepRefs {
  const empty: StepRefs = { compacted: new Set(), dropped: new Map() };
  if (hasStepLog(dir)) {
    const raw = readTextOr(stepLogFile(dir));
    if (!raw.includes('"covers"') && !raw.includes('"drop"')) return empty;
    const v = readStepView(dir);
    return { compacted: new Set(v.compacted.map((b) => b.id)), dropped: v.dropped };
  }
  if (!exists(compactedMdFile(dir))) return empty;
  return { compacted: new Set(looseBlocks(readTextOr(compactedMdFile(dir))).map((b) => b.id)), dropped: new Map() };
}

/* -------------------------------- rendering ------------------------------- */

const FALLBACK_STEPS_HEAD = '<!-- dolly steps · append-only, newest at the bottom -->\n# Full step context\n';
const FALLBACK_COMPACTED_HEAD = '<!-- dolly steps (compacted) · moved here verbatim by `dolly compact` -->\n# Compacted step context\n';

/**
 * A record's text is rendered as it is: escaped when it was written (new
 * steps), or exactly as an older steps.md held it (the v10 migration) — a 2026
 * step that discusses `<!-- dolly:step 0001 -->` inline keeps its bytes. Only
 * a marker standing on a line of its own could end a block early, and no
 * record dolly wrote holds one; one that does anyway is escaped here.
 */
function ownLineSafe(text: string): string {
  return text.replace(/^([ \t]*)<!--(\s*\/?\s*dolly:)/gm, '$1&lt;!--$2');
}

/** md.appendBlock's layout, without re-escaping text the record already holds escaped */
export function renderBlocks(head: string, blocks: StepBlock[]): string {
  let out = head;
  for (const b of blocks) {
    const { start, end } = blockMarkers(`${b.kind} ${b.id}`);
    const sep = out === '' ? '' : out.endsWith('\n\n') ? '' : out.endsWith('\n') ? '\n' : '\n\n';
    out = `${out}${sep}${start}\n${b.text}\n${end}\n`;
  }
  return out;
}

export function renderStepsMd(v: StepView): string {
  return renderBlocks(v.heads.steps ?? FALLBACK_STEPS_HEAD, v.live);
}

/** null when nothing was ever compacted: there is no such file */
export function renderCompactedMd(v: StepView): string | null {
  if (!v.compacted.length && v.heads.compacted === undefined) return null;
  return renderBlocks(v.heads.compacted ?? FALLBACK_COMPACTED_HEAD, v.compacted);
}

/**
 * Bring steps.md and steps.compacted.md in line with the record — unless one
 * of them holds something the record does not (see {@link stepsDrift}): then
 * nothing is rendered over it and false comes back. The record itself is
 * already safe; the rendering waits for a person.
 */
export function writeStepRenderings(dir: string): boolean {
  const v = readStepView(dir);
  if (!v.logged) return true;
  const drift = stepsDrift(dir);
  if (drift && (drift.stray.length || drift.importable.length)) return false;
  const want = renderStepsMd(v);
  if (readTextOr(stepsMdFile(dir), '\u0000') !== want) writeText(stepsMdFile(dir), want);
  const wantC = renderCompactedMd(v);
  if (wantC !== null && readTextOr(compactedMdFile(dir), '\u0000') !== wantC) writeText(compactedMdFile(dir), wantC);
  return true;
}

/**
 * The text of steps.md and steps.compacted.md as the record renders them —
 * what `recall` searches and points `path:line` into. Before the v10
 * migration, the files themselves. null for a file that does not exist.
 */
export function stepsTexts(dir: string): { steps: string | null; compacted: string | null } {
  if (!hasStepLog(dir)) {
    return {
      steps: exists(stepsMdFile(dir)) ? readTextOr(stepsMdFile(dir)) : null,
      compacted: exists(compactedMdFile(dir)) ? readTextOr(compactedMdFile(dir)) : null,
    };
  }
  const v = readStepView(dir);
  return { steps: renderStepsMd(v), compacted: renderCompactedMd(v) };
}

/* --------------------------------- writing -------------------------------- */

export function appendStepRecord(dir: string, rec: StepRecord): void {
  assertLocksHeld();
  appendLine(stepLogFile(dir), JSON.stringify(rec));
}

/** the number the next step or rollup takes: past every one ever recorded */
export function highestStepNumber(v: StepView): number {
  let n = 0;
  for (const b of v.all) if (b.n > n) n = b.n;
  return n;
}

/* ------------------------- strict reading (migration) --------------------- */

const START = /^<!--\s*dolly:(step|rollup)[ \t]+([^\s>]+)[ \t]*-->[ \t]*\r?$/;
const END = /^<!--\s*\/dolly:(step|rollup)[ \t]+([^\s>]+)[ \t]*-->[ \t]*\r?$/;

export interface ParsedBlock {
  kind: BlockKind;
  id: string;
  text: string;
  /** 1-based line of the start marker */
  line: number;
}

export interface ParsedSteps {
  /** everything before the first block, verbatim */
  preamble: string;
  blocks: ParsedBlock[];
  /** why the file cannot be taken apart block by block without guessing */
  problems: string[];
}

/**
 * Take a steps file apart into its preamble and whole blocks, or say exactly
 * why that is not possible. Unlike the tolerant reader, nothing is skipped:
 * markers must pair up in order, nothing but blank lines may sit between
 * blocks, and a block may carry one step header. A union merge that wove two
 * sides together fails one of these — and is reported, never untangled by
 * guessing which line was whose.
 */
export function parseStepsFile(src: string): ParsedSteps {
  const lines = src.split('\n');
  const blocks: ParsedBlock[] = [];
  const problems: string[] = [];
  let open: { kind: BlockKind; id: string; at: number } | null = null;
  let preambleEnd = -1;
  let offset = 0;
  let preambleBytes = src.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const s = START.exec(line);
    const e = END.exec(line);
    if (s) {
      if (open) {
        problems.push(`line ${i + 1}: ${s[1]} ${s[2]} starts inside ${open.kind} ${open.id} (line ${open.at + 1}) — two blocks woven together`);
        break;
      }
      if (preambleEnd === -1) {
        preambleEnd = i;
        preambleBytes = offset;
      }
      open = { kind: s[1] as BlockKind, id: s[2], at: i };
    } else if (e) {
      if (!open) {
        problems.push(`line ${i + 1}: an end marker for ${e[1]} ${e[2]} with no start`);
        break;
      }
      if (e[1] !== open.kind || e[2] !== open.id) {
        problems.push(`line ${i + 1}: ${e[1]} ${e[2]} ends inside ${open.kind} ${open.id} (line ${open.at + 1}) — two blocks woven together`);
        break;
      }
      const text = lines.slice(open.at + 1, i).join('\n').trim();
      const heads = text.split('\n').filter((l) => /^## \d+ · /.test(l)).length;
      if (heads > 1) {
        problems.push(`line ${open.at + 1}: ${open.kind} ${open.id} holds ${heads} step headers — two steps fused into one block`);
        break;
      }
      blocks.push({ kind: open.kind, id: open.id, text, line: open.at + 1 });
      open = null;
    } else if (!open && preambleEnd !== -1 && line.trim()) {
      problems.push(`line ${i + 1}: text outside any block`);
      break;
    }
    offset += line.length + 1;
  }
  if (!problems.length && open) problems.push(`line ${open.at + 1}: ${open.kind} ${open.id} has no end marker`);
  // the tolerant reader must not see a block this one did not (an
  // unneutralised marker in the middle of a line)
  if (!problems.length && looseBlocks(src).length !== blocks.length) {
    problems.push('a block marker sits inside a line of prose');
  }
  return { preamble: src.slice(0, preambleBytes), blocks, problems };
}

function recordOf(b: ParsedBlock): StepRecord {
  const d = describe(b.kind, b.id, b.text);
  const rec: StepRecord = { v: 1, kind: b.kind, id: b.id, n: d.n, at: d.at, by: d.by, text: b.text };
  if (d.status) rec.status = d.status;
  if (d.files.length) rec.files = d.files;
  if (d.source) rec.source = d.source;
  return rec;
}

/**
 * The records an unmigrated task's steps.md and steps.compacted.md hold —
 * deterministic, so two branches that each migrate the same task write the
 * same lines for the blocks they share. Refused, with the reason, when either
 * file cannot be taken apart without guessing.
 */
export function legacyRecords(dir: string, created: string): { records: StepRecord[] } | { refused: string } {
  const records: StepRecord[] = [];
  const seen = new Set<string>();
  const add = (r: StepRecord) => {
    const k = r.kind === 'head' ? `head\u0000${r.file}` : blockKey({ kind: r.kind, id: r.id!, text: r.text! });
    if (seen.has(k)) return;
    seen.add(k);
    records.push(r);
  };
  for (const [file, which] of [[stepsMdFile(dir), 'steps'], [compactedMdFile(dir), 'compacted']] as const) {
    if (!exists(file)) continue;
    const p = parseStepsFile(readTextOr(file));
    if (p.problems.length) return { refused: `${path.basename(file)} ${p.problems[0]}` };
    const bad = p.blocks.find((b) => !STEP_ID.test(b.id));
    if (bad) return { refused: `${path.basename(file)} line ${bad.line}: "${bad.id}" cannot be a step id` };
    add({ v: 1, kind: 'head', file: which, at: created, by: '', text: p.preamble });
    for (const b of p.blocks) add(recordOf(b));
    if (which === 'compacted' && p.blocks.length) {
      records.push({ v: 1, kind: 'moved', at: created, by: '', covers: [...new Set(p.blocks.map((b) => b.id))] });
    }
  }
  return { records };
}

/* ---------------------------------- drift --------------------------------- */

export interface StepsDrift {
  /** the renderings on disk differ from the record */
  stale: boolean;
  /** whole blocks a rendering holds that the record does not: imported, never dropped */
  importable: { block: StepBlock; compacted: boolean; file: string }[];
  /** other text a rendering holds that the record does not: reported, never guessed at */
  stray: { file: string; line: number; text: string }[];
}

/** dolly's own preamble lines — a rendering carrying one of these hides nothing */
const OWN_PREAMBLE = [
  /^<!-- dolly steps .*-->$/,
  /^# (Full|Compacted) step context( — .*)?$/,
  /^Short summaries live in `\.\.\/task\.md`\./,
  /^decisions and why, options rejected, gotchas, snippets, what to do next\.$/,
  /^These bodies were rolled up into a `rollup` entry/,
  /^Nothing here was edited; `dolly recall` still searches it\.$/,
];

/**
 * How steps.md and steps.compacted.md compare with steps.jsonl. A rendering
 * that merely lags (a merge, a deleted file) is stale and re-rendered. One
 * that holds something the record does not — blocks appended on a branch
 * that had not migrated, text someone typed — is never overwritten: whole
 * blocks are imported, anything else is reported and the file left alone.
 */
export function stepsDrift(dir: string, extra: StepRecord[] = []): StepsDrift | null {
  if (!hasStepLog(dir)) return null;
  // `extra`: the drift as it would be with these records appended — how a
  // recovery checks it accounts for every line before it writes one
  const v = extra.length ? (({ records, problems }) => viewOf([...records, ...extra], problems))(readStepRecords(dir)) : readStepView(dir);
  const want = renderStepsMd(v);
  const wantC = renderCompactedMd(v);
  const have = exists(stepsMdFile(dir)) ? readTextOr(stepsMdFile(dir)) : null;
  const haveC = exists(compactedMdFile(dir)) ? readTextOr(compactedMdFile(dir)) : null;
  const out: StepsDrift = { stale: have !== want || haveC !== wantC, importable: [], stray: [] };
  if (!out.stale) return out;
  const known = new Set<string>();
  const keys = new Set(v.all.map(blockKey));
  const learn = (text: string) => {
    for (const l of text.split('\n')) known.add(l.trimEnd());
  };
  for (const b of v.all) learn(renderBlocks('', [b]));
  for (const h of [v.heads.steps, v.heads.compacted, want, wantC]) if (h) learn(h);
  const isKnown = (l: string) => !l.trim() || known.has(l.trimEnd()) || OWN_PREAMBLE.some((re) => re.test(l.trim()));
  for (const [file, src, compacted] of [[STEPS_MD, have, false], [COMPACTED_MD, haveC, true]] as const) {
    if (src === null) continue;
    const p = parseStepsFile(src);
    if (!p.problems.length) {
      for (const b of p.blocks) {
        if (keys.has(blockKey(b))) continue;
        if (STEP_ID.test(b.id)) out.importable.push({ block: describe(b.kind, b.id, b.text), compacted, file });
        else out.stray.push({ file, line: b.line, text: `<!-- dolly:${b.kind} ${b.id} -->` });
      }
      p.preamble.split('\n').forEach((l, i) => {
        if (!isKnown(l)) out.stray.push({ file, line: i + 1, text: l });
      });
    } else {
      src.split('\n').forEach((l, i) => {
        if (!isKnown(l)) out.stray.push({ file, line: i + 1, text: l });
      });
    }
  }
  return out;
}

/** the record of a block found in a rendering, ready to append */
export function importedRecord(b: StepBlock, file: string): StepRecord {
  const rec: StepRecord = { v: 1, kind: b.kind, id: b.id, n: b.n, at: b.at, by: b.by, text: b.text, from: file };
  if (b.status) rec.status = b.status;
  if (b.files.length) rec.files = b.files;
  if (b.source) rec.source = b.source;
  return rec;
}
