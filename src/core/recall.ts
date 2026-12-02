/**
 * Full-text recall over everything a store remembers, derived on demand.
 *
 * Decisions live in prose — step notes, superseded specs, planning answers,
 * dreams — and nothing else in dolly searches it: refs match titles, `related`
 * matches recorded files. No text index is kept: every query reads the
 * markdown as it is now, so a hit's `path:line` cannot be stale and the store
 * stays the only source of truth (only `mentionedBy`'s small per-task list of
 * ids keeps to the task cache). BM25 is hand-rolled because zero dependencies
 * is an invariant and the ranking core is small.
 */
import path from 'node:path';
import { listDreams } from './dream.js';
import { isDir, listFiles, readTextOr } from './fsx.js';
import { fileHistory, type FileCommit } from './git.js';
import { projectFile } from './project.js';
import { parseLog, recordedFiles, type LogEntry } from './related.js';
import { Store, byRecency, readProjectIndex } from './store.js';
import { stepsTexts } from './steplog.js';
import { compactedFile, planFile, specFile, stepEntries, stepsFile, taskFile, typedFile } from './task.js';
import { derived } from './taskcache.js';
import { parseWindow, stampMs } from './time.js';
import type { Task } from './types.js';

export type RecallKind = 'task' | 'log' | 'step' | 'spec' | 'plan' | 'dream' | 'project';
/** what `--kind` accepts: the unit kinds, plus `decision` which cuts across them */
export const RECALL_KINDS = ['task', 'log', 'step', 'spec', 'plan', 'dream', 'project', 'decision'] as const;
/** kinds that were folded into another; still accepted on `--kind` */
export const KIND_ALIASES: Record<string, string> = { memo: 'dream', digest: 'dream' };
/** a rolled-up body still answers, below the rollup that replaced it */
const COMPACTED_WEIGHT = 0.6;
/** a week dream is the consolidated view of its days: it should surface first */
const WEEK_WEIGHT = 1.2;

/** one searchable slice of a file: a section, a log entry, a Q&A pair */
interface Unit {
  kind: RecallKind;
  store: Store;
  task: Task | null;
  file: string;
  /** 1-based line number of lines[0] */
  line: number;
  lines: string[];
  /** where in the file: `step 0003`, `spec v2 (superseded)`, `Invariants` */
  label: string;
  heading: string;
  files: string[];
  at: string;
  /** below 1 for material that is no longer current */
  weight: number;
  /**
   * a section someone wrote to record a choice, or a planning answer; unset
   * until asked when only the body could say (see isDecision)
   */
  decision?: boolean;
}

export interface RecallHit {
  kind: RecallKind;
  label: string;
  heading: string;
  file: string;
  line: number;
  snippet: string;
  score: number;
  at: string;
  decision: boolean;
  task: Task | null;
  store: Store;
}

export interface RecallOpts {
  kinds?: string[];
  status?: string;
  /** ISO date or timestamp; units older than this are skipped */
  since?: string;
  taskId?: string;
  limit?: number;
}

export interface RecallResult {
  hits: RecallHit[];
  /** matching units; exact under the limit, counted before de-duplication past it */
  total: number;
  /** query word → the store's word it was confidently corrected to, and searched as */
  fuzzy: Record<string, string>;
  /** query word nothing matched → the store's nearest words, NOT searched: it may be a real word the store never used */
  suggest: Record<string, string[]>;
  /** stores that could not be read, with why */
  skipped: { root: string; reason: string }[];
}

/* -------------------------------- tokens --------------------------------- */

/**
 * Function words only. related.ts keeps its own list for title overlap, where
 * "add" and "fix" are noise; here they can be exactly what someone looks for.
 */
const STOP = new Set([
  'the', 'an', 'and', 'or', 'of', 'to', 'for', 'in', 'on', 'with', 'is', 'be', 'as', 'at', 'by',
  'it', 'its', 'this', 'that', 'from', 'into', 'via', 'are', 'was', 'were', 'not', 'no', 'but',
  'if', 'then', 'so', 'do', 'does', 'we', 'you', 'they', 'there', 'than', 'has', 'have', 'had',
]);

/** a word, or a compound of words joined by . _ / - (a path, a slug, a flag) */
const WORD = /[\p{L}\p{N}]+(?:[._/-][\p{L}\p{N}]+)*/gu;
const WORD_ASCII = /[A-Za-z0-9]+(?:[._/-][A-Za-z0-9]+)*/g;
/** a lower-to-upper step inside a word: `saveTask`, `parseJSON`, `HTTPServer` */
const CAMEL = /\p{Ll}\p{Lu}|\p{Lu}\p{Lu}\p{Ll}/u;
const CAMEL_CUT = /(?<=[\p{Ll}\p{N}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u;
/** scripts written without spaces between words */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUNS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

function undouble(w: string): string {
  return /([^aeiouls])\1$/.test(w) ? w.slice(0, -1) : w;
}

/**
 * Light suffix stripping. Not linguistics — query and corpus go through the
 * same function, so all it has to do is send a word's forms to one term
 * without merging unrelated words. Log lines are past tense and queries are
 * the base form, so the final `e` goes too: merge/merged/merging → `merg`,
 * cache/cached → `cach`. A `-tion`/`-sion` noun meets its verb the same way:
 * migration/migrate → `migrat`, compaction → `compact`.
 */
export function stem(w: string): string {
  if (w.length <= 3 || /\d/.test(w)) return w;
  // a char code, not a Unicode-class regex: this runs on every word of the store
  const c0 = w.charCodeAt(0);
  if (c0 >= 0x400 && c0 <= 0x52f) return stemCyrillic(w);
  let s = w;
  if ((s.endsWith('ies') || s.endsWith('ied')) && s.length > 4) s = `${s.slice(0, -3)}y`;
  else if (s.endsWith('ing') && s.length > 5) s = undouble(s.slice(0, -3));
  // need/speed/seed: an `-eed` this short is the word, not a past tense
  else if (s.endsWith('ed') && s.length > 4 && !(s.endsWith('eed') && s.length <= 6)) s = undouble(s.slice(0, -2));
  else if (/(sses|xes|zes|ches|shes)$/.test(s)) s = s.slice(0, -2);
  else if (s.endsWith('s') && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1);
  if (s.length > 6 && (s.endsWith('tion') || s.endsWith('sion'))) s = s.slice(0, -3);
  else if (s.endsWith('e') && s.length > 3) s = s.slice(0, -1);
  // "string" → "str": a stem with no vowel left was never a suffix
  return /[aeiouy]/.test(s) && s.length >= 3 ? s : w;
}

const CYR_VOWEL = /[аеиоуыэюяёіїє]/;
/** inflectional endings, longest first: noun cases, adjective agreement, verb persons and tenses */
const CYR_ENDINGS = [
  'иями', 'ями', 'ами', 'иях', 'ием', 'ией', 'ого', 'его', 'ому', 'ему', 'ыми', 'ими', 'ешь', 'ишь', 'ете', 'ите',
  'ает', 'яет', 'ают', 'яют', 'ует', 'уют', 'ила', 'ыла', 'ило', 'ыло', 'или', 'ыли', 'ена', 'ено', 'ены', 'ать',
  'ять', 'ить', 'ыть', 'еть', 'уть', 'ам', 'ям', 'ом', 'ем', 'ой', 'ей', 'ий', 'ый', 'ая', 'яя', 'ое', 'ее', 'ые',
  'ие', 'ую', 'юю', 'ою', 'ею', 'ых', 'их', 'ым', 'им', 'ов', 'ев', 'ия', 'ья', 'ье', 'ию', 'ью', 'ии', 'ах', 'ях',
  'ть', 'ет', 'ют', 'ит', 'ят', 'ил', 'ыл', 'ла', 'ло', 'ли', 'на', 'но', 'ны', 'а', 'я', 'о', 'е', 'и', 'ы', 'у',
  'ю', 'ь', 'й',
];

/**
 * Russian (and close kin) inflects by ending: "миграция", "миграции",
 * "миграцию" are one word. Strip the longest known ending while a stem of
 * three letters with a vowel remains — consistency between query and corpus
 * is what matters, as with the English stemmer.
 */
function stemCyrillic(w: string): string {
  let s = w.replace(/ё/g, 'е');
  if (s.length > 5 && /(ся|сь)$/.test(s)) s = s.slice(0, -2);
  for (const e of CYR_ENDINGS) {
    if (!s.endsWith(e)) continue;
    const rest = s.slice(0, -e.length);
    if (rest.length >= 3 && CYR_VOWEL.test(rest)) s = rest;
    break;
  }
  return s;
}

/**
 * Each word's term, once per process: a store says the same few thousand
 * words over and over, and stemming every occurrence was a third of a recall.
 * '' for a word that is no term. Bounded, since the MCP server lives long.
 */
const TERMS = new Map<string, string>();

function pushWord(w: string, out: string[]): void {
  let t = TERMS.get(w);
  if (t === undefined) {
    t = w.length < 2 || STOP.has(w) ? '' : stem(w);
    if (TERMS.size > 200_000) TERMS.clear();
    TERMS.set(w, t);
  }
  if (t) out.push(t);
}

/**
 * Han, kana and Hangul runs have no spaces, so a whole sentence was one
 * term. Each character and each overlapping pair is one instead — the usual
 * way to search CJK without a dictionary.
 */
function pushCjk(run: string, out: string[]): void {
  const chars = [...run];
  for (let i = 0; i < chars.length; i++) {
    out.push(chars[i]);
    if (i + 1 < chars.length) out.push(chars[i] + chars[i + 1]);
  }
}

/** one word as written (`lower` is it lowercased): camelCase parts and CJK runs split out, the rest stemmed */
function pushTerm(orig: string, lower: string, out: string[], ascii: boolean): void {
  if (!ascii && CJK.test(orig)) {
    for (const m of orig.matchAll(CJK_RUNS)) {
      if (CJK.test(m[0])) pushCjk(m[0], out);
      else pushTerm(m[0], m[0].toLowerCase(), out, ascii);
    }
    return;
  }
  // `IDs`, `APIs`: a plural acronym, not two words
  if (lower !== orig && CAMEL.test(orig) && !/^\p{Lu}+s$/u.test(orig)) {
    // `saveTask` is kept whole, so it can match exactly, and as "save task"
    out.push(lower);
    for (const part of orig.split(CAMEL_CUT)) pushWord(part.toLowerCase(), out);
    return;
  }
  pushWord(lower, out);
}

/**
 * Terms of a text. A compound is kept whole (so `src/core/lock.ts` can match
 * exactly), with its basename and each part as well (so "lock" still finds it).
 * Case decides word boundaries before it is folded away: `saveTask` is found
 * by "save task".
 */
export function tokenize(text: string, out: string[] = []): string[] {
  // the Unicode classes cost ~2x; nearly every line of a store is plain ASCII
  // or ASCII words between dashes and arrows, and there lowercasing keeps
  // every offset, so a word's original casing is sliced out only on a line
  // that has any
  const ascii = wordsAscii(text);
  const lowerText = ascii ? text.toLowerCase() : text;
  const cased = ascii && lowerText !== text;
  const re = ascii ? WORD_ASCII : WORD;
  re.lastIndex = 0;
  for (let m = re.exec(lowerText); m; m = re.exec(lowerText)) {
    const orig = cased ? text.slice(m.index, m.index + m[0].length) : m[0];
    const raw = ascii ? m[0] : orig.toLowerCase();
    if (!/[._/-]/.test(raw)) {
      pushTerm(orig, raw, out, ascii);
      continue;
    }
    out.push(raw);
    if (raw.includes('/')) out.push(raw.slice(raw.lastIndexOf('/') + 1));
    const lowParts = raw.split(/[._/-]+/);
    const parts = orig === raw ? lowParts : orig.split(/[._/-]+/);
    for (let i = 0; i < parts.length; i++) pushTerm(parts[i], lowParts[i], out, ascii);
  }
  return out;
}

/**
 * Are the only letters and digits of `text` ASCII? Punctuation outside ASCII
 * — dashes, arrows, bullets, quotes, box drawing, check marks — only
 * separates words, so a line of English with an em dash still takes the
 * ASCII path; an accented, Cyrillic or CJK letter does not.
 */
function wordsAscii(text: string): boolean {
  return !/[^\x00-\x7f]/.test(text) || !/[^\x00-\x7f\u00a0-\u00bf\u00d7\u00f7\u2000-\u206f\u2190-\u23ff\u2500-\u27bf]/.test(text);
}

/** the words of a text as written, lowercased and unstemmed — what a typo is corrected against */
function rawWords(text: string, out: Set<string>): void {
  for (const m of text.matchAll(wordsAscii(text) ? WORD_ASCII : WORD)) {
    for (const part of m[0].split(/[._/-]+/)) {
      const words = part.toLowerCase() !== part && CAMEL.test(part) ? part.split(CAMEL_CUT) : [part];
      for (const w of words) if (w.length >= 3 && !/\d/.test(w)) out.add(w.toLowerCase());
    }
  }
}

/** one word of the query as typed: its own term plus, for a compound, its parts */
interface Group {
  word: string;
  terms: Map<string, number>;
}

interface Query {
  groups: Group[];
  phrases: string[];
}

export function parseQuery(q: string): Query {
  const phrases: string[] = [];
  const rest = q.replace(/"([^"]+)"/g, (_, p: string) => {
    phrases.push(p.toLowerCase().trim());
    return ` ${p} `;
  });
  const groups: Group[] = [];
  const typed: string[] = [];
  for (const m of rest.matchAll(WORD)) {
    const raw = m[0].toLowerCase();
    typed.push(raw);
    if (groups.some((g) => g.word === raw)) continue;
    const terms = queryTerms(m[0]);
    if (terms.size) groups.push({ word: raw, terms });
  }
  // "save task" may be `saveTask` written apart, and "not a human" is
  // `notAHuman`: a few plain words typed together also match the identifier
  // they spell — one rare term shared by every group, so it counts once
  if (typed.length >= 2 && typed.length <= 4 && typed.every((w) => /^[\p{L}\p{N}]+$/u.test(w) && !CJK.test(w))) {
    const joined = typed.join('');
    for (const g of groups) if (!g.terms.has(joined)) g.terms.set(joined, 1 / groups.length);
  }
  return { groups, phrases: phrases.filter(Boolean) };
}

/**
 * What one typed word may match, and how much each counts. A path's parts
 * ("src", "core", "ts") are in nearly every step, so a path query matches the
 * path, then its basename, then the bare name — never the directories.
 */
function queryTerms(orig: string): Map<string, number> {
  const raw = orig.toLowerCase();
  const terms = new Map<string, number>();
  const put = (t: string, w: number) => {
    if (t && !terms.has(t)) terms.set(t, w);
  };
  if (!/[._/-]/.test(raw)) {
    const toks = tokenize(orig);
    // a CJK query matches by character pairs: one character of it matches nearly everything
    const cjk = [...orig].filter((c) => CJK.test(c)).length;
    // `saveTask` typed as such: the identifier first, its words after
    const camel = raw !== orig && toks[0] === raw;
    toks.forEach((t, i) => {
      if (cjk >= 2 && t.length === 1 && CJK.test(t)) return;
      put(t, camel && i > 0 ? 0.5 : 1);
    });
    return terms;
  }
  put(raw, 1);
  const base = raw.slice(raw.lastIndexOf('/') + 1);
  const file = /^(.+)\.[\p{L}\p{N}]{1,4}$/u.exec(base);
  if (raw.includes('/') || file) {
    put(base, 0.8);
    for (const t of tokenize((file?.[1] ?? base).replace(/[._-]+/g, ' '))) put(t, 0.3);
    return terms;
  }
  for (const t of tokenize(raw.replace(/[._/-]+/g, ' '))) put(t, 0.5);
  return terms;
}

/* --------------------------------- corpus -------------------------------- */

const DECISION_HEADING = /\b(decisions?|decided|choices?|dead[ -]?ends?|rejected|why|trade-?offs?|chose|gotchas?|alternatives?|lessons?|went wrong)\b/i;
/**
 * A choice recorded in the prose itself, not under a decision heading: a
 * labelled line ("Rejected: …", "**Decision:** …", "Why not X —") or a
 * phrase that only a choice uses ("considered and rejected", "decided to",
 * "chose X over Y"). Most decisions in a step note are written this way.
 */
const DECISION_LINE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?(?:\*\*|__)?(?:decisions?|decided|rejected|dead[ -]?ends?|chose|chosen|trade-?offs?|alternatives?(?: considered)?|ruled out|not doing|why not|gotchas?)\b[^:\n]{0,40}?(?:\*\*|__)?\s*[:—–]/i;
const DECISION_PHRASE = /\b(?:decided (?:to|on|against|that)|(?:considered|tried|proposed|discussed) and (?:rejected|dropped|abandoned)|ruled out|chose (?:\S+ ){1,4}(?:over|instead of)|went with|opted (?:for|to|against))\b/i;
/** importer-written sections of an auto-logged step: tool traces, not prose */
const NOISE_HEADING = /^(Work chain|Commands run|Tools)\b/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const MARKER = /^<!--.*-->\s*$/;
/**
 * A title-only unit (`# <id> · <title>`) answers for a task that has nothing
 * else to say, below any line of content: a quarter of the top hits were
 * titles, and the title already lifts every hit of its task.
 */
const TITLE_WEIGHT = 0.35;

/** a unit's decision flag, its body read only when asked — `--kind decision`, or a shown hit */
function isDecision(u: Unit): boolean {
  if (u.decision === undefined) {
    u.decision = u.lines.some((l) => DECISION_LINE.test(l) || DECISION_PHRASE.test(l) || (HEADING.test(l) && DECISION_HEADING.test(l)));
  }
  return u.decision;
}

/**
 * Append every item. Not `out.push(...items)`: a spread passes each item as an
 * argument, and a 5k-task store's units overflowed the call stack — which
 * recall reported as "0 matches".
 */
function pushAll<T>(out: T[], items: T[]): void {
  for (const x of items) out.push(x);
}

function readLines(file: string): string[] | null {
  const raw = readTextOr(file);
  return raw ? raw.split('\n') : null;
}

/** split lines[from, to) into heading-led sections, each a unit */
function sections(
  base: Omit<Unit, 'line' | 'lines' | 'heading' | 'decision'>,
  lines: string[],
  from: number,
  to: number,
  split = /^#{1,6}\s/,
): Unit[] {
  const out: Unit[] = [];
  let start = from;
  // the headings above this one: `### Use flock` under `## Decisions` is a decision too
  const above: { level: number; decision: boolean }[] = [];
  const flush = (end: number) => {
    if (end <= start) return;
    const chunk = lines.slice(start, end);
    const head = HEADING.exec(chunk[0]);
    const heading = head?.[2]?.trim() ?? '';
    let inherited = false;
    if (head) {
      const level = head[1].length;
      while (above.length && above[above.length - 1].level >= level) above.pop();
      inherited = above.some((a) => a.decision);
      above.push({ level, decision: DECISION_HEADING.test(heading) });
    }
    // headings with nothing under them (a spec's `# <title>`, a dream file's
    // `# Dreams · …`) are not a hit: the sections below them are
    if (!chunk.some((l) => l.trim() && !MARKER.test(l) && !HEADING.test(l))) return;
    if (NOISE_HEADING.test(heading)) return;
    const decision = inherited || DECISION_HEADING.test(heading) ? true : undefined;
    for (const [at, part] of paragraphs(chunk)) {
      out.push({ ...base, line: start + at + 1, lines: part, heading, decision });
    }
  };
  for (let i = from; i < to; i++) {
    if (i > start && split.test(lines[i])) {
      flush(i);
      start = i;
    }
  }
  flush(to);
  return out;
}

/** a section longer than this is searched in paragraph-sized pieces */
const LONG_SECTION = 14;

/**
 * Cut a long section at blank lines and bullet starts. A 40-line step note is
 * one section, and BM25's length normalisation buries one apt line in it
 * under a short section that merely names the word.
 */
function paragraphs(chunk: string[]): [number, string[]][] {
  if (chunk.length <= LONG_SECTION) return [[0, chunk]];
  const out: [number, string[]][] = [];
  let from = 0;
  for (let i = 1; i <= chunk.length; i++) {
    const size = i - from;
    const edge = i === chunk.length || (size >= 4 && (!chunk[i].trim() || /^\s{0,2}([-*]|\d+\.)\s/.test(chunk[i])));
    if (edge || size >= LONG_SECTION) {
      const part = chunk.slice(from, i);
      if (part.some((l) => l.trim() && !MARKER.test(l))) out.push([from, part]);
      from = i;
    }
  }
  return out;
}

function backticked(s: string): string[] {
  return [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
}

function logStamp(s: string): string {
  // `2026-09-29 14:26Z` → sortable ISO
  return s.replace(' ', 'T');
}

function taskUnits(store: Store, task: Task): Unit[] {
  const out: Unit[] = [];
  const base = { store, task, files: [] as string[], at: task.meta.updated, weight: 1 };

  const tmd = readLines(taskFile(task.dir));
  if (tmd) {
    // skip frontmatter: the title is in the `# ` heading, the rest is metadata
    let i = 0;
    if (tmd[0] === '---') {
      i = 1;
      while (i < tmd.length && tmd[i] !== '---') i++;
      i++;
    }
    for (const u of sections({ ...base, kind: 'task', file: taskFile(task.dir), label: 'task' }, tmd, i, tmd.length, /^##?\s/)) {
      if (/^Full Context$/.test(u.heading)) continue;
      if (u.heading !== 'Log') {
        const first = u.lines.findIndex((l) => l.trim());
        if (first >= 0 && /^#\s/.test(u.lines[first])) {
          // `# <id> · <title>` and the rendered header under it: the title
          // alone, so a task with nothing else written is still found
          u.heading = task.meta.title;
          u.line += first;
          u.lines = [u.lines[first]];
          u.weight = TITLE_WEIGHT;
        }
        out.push(u);
        continue;
      }
      // the log: one unit per entry, with the files and stamp it carries
      let cur: Unit | null = null;
      u.lines.forEach((l, k) => {
        const m = /^- `([^`]*)`\s*@\S+?:/.exec(l);
        if (m) {
          cur = { ...base, kind: 'log', file: u.file, label: 'log', line: u.line + k, lines: [l], heading: '', files: [], at: logStamp(m[1]) };
          out.push(cur);
        } else if (cur && /^\s+\S/.test(l)) {
          cur.lines.push(l);
          const files = /files:\s*(.+?)(?:\s*·\s*full:|$)/.exec(l)?.[1];
          if (files) pushAll(cur.files, backticked(files));
        } else cur = null;
      });
    }
  }

  // the rendering of the step record, which is what the files hold — so a
  // hit's line is a line of the file it names
  const texts = stepsTexts(task.dir);
  if (texts.steps) pushAll(out, stepUnits(base, texts.steps.split('\n'), stepsFile(task.dir), 1));
  if (texts.compacted) pushAll(out, stepUnits(base, texts.compacted.split('\n'), compactedFile(task.dir), COMPACTED_WEIGHT, ' (compacted)'));

  const spec = readLines(specFile(task.dir));
  if (spec) {
    let label = '';
    let weight = 1;
    let from = -1;
    const flush = (to: number) => {
      if (from < 0) return;
      for (const u of sections({ ...base, kind: 'spec', file: specFile(task.dir), label, weight }, spec, from, to)) {
        // a spec's `# <title>` is the task's title again; what follows it is the content
        if (/^#\s/.test(u.lines[0])) {
          const rest = u.lines.findIndex((l, k) => k > 0 && l.trim() && !MARKER.test(l));
          if (rest < 0) continue;
          u.line += rest;
          u.lines = u.lines.slice(rest);
          u.heading = '';
        }
        out.push(u);
      }
      from = -1;
    };
    spec.forEach((l, k) => {
      if (/^<!--\s*dolly:spec-current\s*-->/.test(l)) {
        label = `spec v${task.meta.spec_version}`;
        weight = 1;
        from = k + 1;
      } else if (/^<!--\s*dolly:spec-history\s*-->/.test(l)) {
        weight = 0.5;
      } else if (/^<!--\s*\/dolly:spec-(current|history)\s*-->/.test(l)) {
        flush(k);
      } else if (weight === 0.5 && /^## v(\d+) — /.test(l)) {
        flush(k);
        label = `spec v${/^## v(\d+)/.exec(l)![1]} (superseded)`;
        from = k;
      }
    });
  }

  const plan = readLines(planFile(task.dir));
  if (plan) {
    for (const u of sections({ ...base, kind: 'plan', file: planFile(task.dir), label: 'plan' }, plan, 0, plan.length, /^##\s/)) {
      // before the first section: `# Plan — <title>` and the interview
      // template's own instructions, the same in every plan
      if (!u.heading || /^Plan — /.test(u.heading)) continue;
      if (u.heading !== 'Q&A') {
        out.push(u);
        continue;
      }
      // every answered question is a decision someone made on purpose
      const pairs = sections({ ...base, kind: 'plan', file: u.file, label: 'plan Q&A' }, plan, u.line, u.line - 1 + u.lines.length, /^\*\*Q\b/);
      for (const p of pairs) {
        p.heading = p.lines[0].replace(/^\*\*Q[^*]*\*\*\s*/, '').trim();
        p.decision = true;
        out.push(p);
      }
    }
  }
  return out;
}

/** step blocks of a steps file; `weight` < 1 marks material already rolled up */
function stepUnits(
  base: Omit<Unit, 'kind' | 'file' | 'label' | 'line' | 'lines' | 'heading' | 'decision'>,
  lines: string[],
  file: string,
  weight: number,
  suffix = '',
): Unit[] {
  const out: Unit[] = [];
  let from = -1;
  let id = '';
  lines.forEach((l, k) => {
    const open = /^<!--\s*dolly:(step|rollup)\s+(\S+?)\s*-->/.exec(l);
    if (open) {
      from = k + 1;
      id = `${open[1]} ${open[2]}${suffix}`;
      return;
    }
    if (from < 0 || !/^<!--\s*\/dolly:(step|rollup)\s/.test(l)) return;
    const block = lines.slice(from, k);
    const head = /^## \S+ · (\S+)/.exec(block[0] ?? '');
    const files = backticked(block.find((b) => /^- files:/.test(b)) ?? '');
    const units = sections({ ...base, kind: 'step', file, label: id, files: [], at: head?.[1] ?? base.at, weight }, lines, from, k);
    // the block's own `## NNNN · stamp` line and its `- files:` bullets are
    // metadata, not prose: a hit on them says nothing the log does not
    const first = units[0];
    if (first && /^\d{4} · /.test(first.heading)) {
      let skip = 0;
      while (skip < first.lines.length && /^(## \d{4} · |- (task status|files|source|covers|moved):|\s*$)/.test(first.lines[skip])) skip++;
      first.lines = first.lines.slice(skip);
      first.line += skip;
      first.heading = '';
      if (!first.lines.some((l) => l.trim() && !MARKER.test(l))) units.shift();
    }
    // the files belong to the step once, not to every section of its note
    if (units[0]) units[0].files = files;
    pushAll(out, units);
    from = -1;
  });
  return out;
}

function storeUnits(store: Store): Unit[] {
  const out: Unit[] = [];
  for (const task of store.loadTasks()) pushAll(out, taskUnits(store, task));
  const base = { store, task: null, files: [] as string[], weight: 1 };

  const proj = readLines(projectFile(store));
  if (proj) {
    pushAll(out, sections({ ...base, kind: 'project', file: projectFile(store), label: 'project brief', at: '' }, proj, 0, proj.length, /^##\s/));
  }
  // dreams, one unit per section of each dream block
  const files = new Map<string, string>();
  for (const d of listDreams(store)) files.set(d.file, d.period);
  for (const [file, period] of files) {
    const lines = readLines(file);
    const weight = /W\d{2}$/.test(period) ? WEEK_WEIGHT : 1;
    if (lines) pushAll(out, sections({ ...base, kind: 'dream', file, label: `dream ${period}`, at: period, weight }, lines, 0, lines.length, /^#{2,4}\s/));
  }
  // what came before dreams — memos and digests — stays searchable as such
  for (const [dir, label] of [['memo', 'memo'], ['digests', 'digest']] as const) {
    const full = path.join(store.root, dir);
    if (!isDir(full)) continue;
    for (const name of listFiles(full).filter((f) => f.endsWith('.md'))) {
      const file = path.join(full, name);
      const lines = readLines(file);
      const id = name.replace(/\.md$/, '');
      if (lines) pushAll(out, sections({ ...base, kind: 'dream', file, label: `${label} ${id}`, at: /^\d{4}-\d{2}-\d{2}$/.test(id) ? id : '' }, lines, 0, lines.length, /^##\s/));
    }
  }
  return out;
}

/* --------------------------------- ranking ------------------------------- */

const K1 = 1.2;
const B = 0.75;

function unitTokens(u: Unit): string[] {
  const out: string[] = [];
  for (const l of u.lines) if (!MARKER.test(l)) tokenize(l, out);
  // a heading is what the section is about: count it twice
  if (u.heading) tokenize(u.heading, out);
  for (const f of u.files) tokenize(f, out);
  return out;
}

interface Scored {
  unit: Unit;
  score: number;
}

function score(units: Unit[], q: Query): { scored: Scored[]; df: Map<string, number> } {
  const want = new Map<string, number>();
  for (const g of q.groups) for (const [t, w] of g.terms) want.set(t, Math.max(want.get(t) ?? 0, w));
  const tfs: Map<string, number>[] = [];
  const lens: number[] = [];
  const df = new Map<string, number>();
  let total = 0;
  for (const u of units) {
    const toks = unitTokens(u);
    const tf = new Map<string, number>();
    for (const t of toks) if (want.has(t)) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    tfs.push(tf);
    lens.push(toks.length);
    total += toks.length;
  }
  const n = units.length;
  const avg = n ? total / n : 1;
  const now = Date.now();
  const titles = new Map<string, Set<string>>();
  const inTitle = (task: Task): boolean => {
    let toks = titles.get(task.meta.id);
    if (!toks) titles.set(task.meta.id, (toks = new Set(tokenize(task.meta.title))));
    return q.groups.some((g) => [...g.terms.keys()].some((t) => toks!.has(t)));
  };
  const scored: Scored[] = [];
  units.forEach((u, i) => {
    const tf = tfs[i];
    if (!tf.size) return;
    let s = 0;
    let groupsHit = 0;
    for (const g of q.groups) {
      let hit = false;
      for (const [t, w] of g.terms) {
        const f = tf.get(t);
        if (!f) continue;
        hit = true;
        const d = df.get(t) ?? 0;
        const idf = Math.log(1 + (n - d + 0.5) / (d + 0.5));
        s += w * idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * lens[i]) / avg)));
      }
      if (hit) groupsHit++;
    }
    if (!s) return;
    // all of the query in one place beats a lot of one word
    s *= 0.4 + (0.6 * groupsHit) / q.groups.length;
    if (q.phrases.length) {
      const text = u.lines.join('\n').toLowerCase();
      if (q.phrases.some((p) => text.includes(p))) s *= 1.5;
    }
    if (u.task && inTitle(u.task)) s *= 1.15;
    const t = Date.parse(u.at);
    if (Number.isFinite(t)) s *= 1 + 0.15 * Math.exp(-(now - t) / (60 * 86_400_000));
    scored.push({ unit: u, score: s * u.weight });
  });
  return { scored, df };
}

/** optimal string alignment distance, cut off past `max` */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2][j - 2] + 1);
      d[i][j] = v;
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > max) return max + 1;
  }
  return d[a.length][b.length];
}

/** two letters side by side, swapped: the typo a hand makes most */
function isSwap(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const diff: number[] = [];
  for (let i = 0; i < a.length && diff.length <= 2; i++) if (a[i] !== b[i]) diff.push(i);
  return diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]];
}

/**
 * Real words a store may simply not contain — tools, languages, common words
 * one letter from another. Never "corrected" into what the store does
 * contain; at most suggested.
 */
const KNOWN_WORDS = new Set(
  (
    'jest vitest mocha jasmine cypress playwright puppeteer eslint prettier biome lint linter linting yarn pnpm npm npx bun deno node ' +
    'rust cargo crate golang python pip poetry ruby rails gem kotlin scala swift java maven gradle bazel cmake make docker podman ' +
    'kubectl helm terraform ansible nginx apache redis kafka mongo mysql postgres sqlite prisma drizzle graphql grpc webpack rollup ' +
    'esbuild vite turbo parcel babel react svelte angular nuxt astro remix express fastify django flask laravel symfony spring ' +
    'linux macos windows android wasm llvm clang emacs vscode tmux cron curl wget grep awk jq gzip tarball regex mutex async await ' +
    'port ports fork forks mock mocks stub stubs spy flaky trial trail angle angel causal casual united untied dairy diary martial marital'
  ).split(' '),
);

/**
 * A query word nothing contains is most likely a typo — or a real word this
 * store never used. Fuzzy subsequence matching (fuzzy.ts) cannot fix a
 * transposition ("compactoin" is not a subsequence of "compaction"), so this
 * is edit distance over the store's own words. It rewrites the query only
 * when confident: a swap of two letters, one edit in a word of six letters or
 * more, two in nine or more, a clear winner, and not a word known to be real.
 * "jest" → "test" and "port" → "part" were all one edit on a short word; those
 * are suggested instead, never searched in its place.
 */
function correct(units: Unit[], q: Query, df: Map<string, number>): { fixed: Record<string, string>; suggest: Record<string, string[]> } {
  const fixed: Record<string, string> = {};
  const suggest: Record<string, string[]> = {};
  const dead = q.groups.filter((g) => ![...g.terms.keys()].some((t) => df.has(t)));
  if (!dead.length) return { fixed, suggest };
  const vocab = new Map<string, number>();
  for (const u of units) {
    const words = new Set<string>();
    for (const l of u.lines) if (!MARKER.test(l)) rawWords(l, words);
    if (u.heading) rawWords(u.heading, words);
    for (const w of words) if (!STOP.has(w)) vocab.set(w, (vocab.get(w) ?? 0) + 1);
  }
  for (const g of dead) {
    const word = g.word;
    if (word.length < 4 || /[._/-]|\d/.test(word) || CJK.test(word)) continue;
    const max = word.length >= 8 ? 2 : 1;
    const found: { t: string; d: number; n: number }[] = [];
    for (const [t, n] of vocab) {
      if (Math.abs(t.length - word.length) > max) continue;
      const d = editDistance(word, t, max);
      if (d <= max) found.push({ t, d, n });
    }
    if (!found.length) continue;
    const best = Math.min(...found.map((f) => f.d));
    const top = found.filter((f) => f.d === best).sort((a, b) => b.n - a.n || a.t.localeCompare(b.t));
    const pick = top[0];
    // two candidates at one distance: the commoner one winning is an accident of the store
    const clear = top.length === 1 || pick.n >= 3 * top[1].n;
    const shape = isSwap(word, pick.t) ? word.length >= 4 : best === 1 ? word.length >= 6 : word.length >= 9;
    if (clear && shape && !KNOWN_WORDS.has(word)) {
      for (const t of tokenize(pick.t)) g.terms.set(t, 1);
      fixed[word] = pick.t;
    } else {
      suggest[word] = top.slice(0, 3).map((f) => f.t);
    }
  }
  return { fixed, suggest };
}

/* --------------------------------- snippet ------------------------------- */

function snippetOf(u: Unit, q: Query, max = 160): { line: number; text: string } {
  let best = -1;
  let bestHits = 0;
  u.lines.forEach((l, k) => {
    if (!l.trim() || MARKER.test(l)) return;
    const toks = new Set(tokenize(l));
    // weighted, so the line naming `src/core/lock.ts` beats one saying "lock"
    let hits = 0;
    for (const g of q.groups) {
      let w = 0;
      for (const [t, tw] of g.terms) if (tw > w && toks.has(t)) w = tw;
      hits += w;
    }
    if (q.phrases.some((p) => l.toLowerCase().includes(p))) hits += 1;
    if (hits > bestHits) {
      best = k;
      bestHits = hits;
    }
  });
  // matched only through the recorded files or the heading: point at the start
  if (best < 0) best = Math.max(0, u.lines.findIndex((l) => l.trim() && !MARKER.test(l)));
  let text = u.lines[best].trim();
  if (text.length > max) {
    const lower = text.toLowerCase();
    const at = Math.max(
      0,
      Math.min(...q.groups.map((g) => lower.indexOf(g.word.slice(0, Math.max(3, g.word.length - 2)))).filter((i) => i >= 0), text.length),
    );
    const start = Math.max(0, Math.min(at - 50, text.length - max));
    text = `${start > 0 ? '…' : ''}${text.slice(start, start + max).trim()}${start + max < text.length ? '…' : ''}`;
  }
  return { line: u.line + best, text };
}

/* ---------------------------------- api ---------------------------------- */

/** `12h`, `30d`, `2w`, `6m` or a date → ISO lower bound (the same window `dolly dream --since` reads) */
export function parseSince(s: string, now = Date.now()): string {
  return new Date(parseWindow(s, now)).toISOString();
}

function keep(u: Unit, opts: RecallOpts): boolean {
  if (opts.kinds?.length) {
    const ok = opts.kinds.some((k) => (k === 'decision' ? isDecision(u) : u.kind === k));
    if (!ok) return false;
  }
  if (opts.status && u.task?.meta.status !== opts.status) return false;
  if (opts.taskId && u.task?.meta.id !== opts.taskId) return false;
  // compared as instants: a week dream's `2026-W02` sorted after every `2026-1…` as a string
  if (opts.since) {
    const at = stampMs(u.at);
    if (!Number.isFinite(at) || at < Date.parse(opts.since)) return false;
  }
  return true;
}

/** why a known store was skipped when its directory no longer exists */
export const STORE_GONE = 'store directory is gone';

/** every store dolly knows, this one first; unreadable ones are reported, never fatal */
export function knownStores(current: Store | null): { stores: Store[]; skipped: RecallResult['skipped'] } {
  const stores: Store[] = current ? [current] : [];
  const skipped: RecallResult['skipped'] = [];
  const seen = new Set(stores.map((s) => path.resolve(s.root)));
  for (const e of Object.values(readProjectIndex())) {
    const root = path.resolve(e.store);
    if (seen.has(root)) continue;
    seen.add(root);
    if (!isDir(root)) {
      skipped.push({ root, reason: STORE_GONE });
      continue;
    }
    try {
      stores.push(new Store({ root, project: e.path, kind: e.local ? 'repo' : 'global' }));
    } catch (err) {
      skipped.push({ root, reason: (err as Error).message });
    }
  }
  return { stores, skipped };
}

export function recall(stores: Store[], query: string, opts: RecallOpts = {}): RecallResult {
  const q = parseQuery(query);
  const skipped: RecallResult['skipped'] = [];
  if (!q.groups.length) return { hits: [], total: 0, fuzzy: {}, suggest: {}, skipped };
  if (opts.kinds) {
    opts = { ...opts, kinds: opts.kinds.map((k) => KIND_ALIASES[k] ?? k) };
    const bad = opts.kinds!.filter((k) => !(RECALL_KINDS as readonly string[]).includes(k));
    if (bad.length) throw new Error(`unknown --kind ${bad.join(', ')} — one of ${RECALL_KINDS.join(', ')}`);
  }
  const units: Unit[] = [];
  for (const s of stores) {
    // one unreadable store must not cost the others; it is reported, never
    // passed off as a store with nothing in it (the caller says so)
    try {
      pushAll(units, storeUnits(s));
    } catch (err) {
      skipped.push({ root: s.root, reason: (err as Error).message });
    }
  }
  // idf comes from the whole corpus; filters only decide what is shown
  let { scored, df } = score(units, q);
  const { fixed: fuzzy, suggest } = correct(units, q, df);
  if (Object.keys(fuzzy).length) ({ scored } = score(units, q));

  scored = scored.filter((s) => keep(s.unit, opts)).sort((a, b) => b.score - a.score);
  const limit = opts.limit && opts.limit > 0 ? opts.limit : Infinity;
  const hits: RecallHit[] = [];
  const seen = new Set<string>();
  for (const { unit: u, score: sc } of scored) {
    // snippets cost a tokenize per line: only build the ones that are shown
    if (hits.length >= limit) break;
    const snip = snippetOf(u, q);
    // a finalized plan is the spec again; the same line twice is one hit
    const key = `${u.store.root}|${u.task?.meta.id ?? u.file}|${snip.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push({
      kind: u.kind,
      label: u.label,
      heading: u.heading,
      file: u.file,
      line: snip.line,
      snippet: snip.text,
      score: Math.round(sc * 1000) / 1000,
      at: u.at,
      decision: isDecision(u),
      task: u.task,
      store: u.store,
    });
  }
  // counted before de-duplication: an estimate past the limit, exact under it
  const total = hits.length < limit ? hits.length : scored.length;
  return { hits, total, fuzzy, suggest, skipped };
}

/* ------------------------------ derived links ---------------------------- */

export interface Mention {
  task: Task;
  file: string;
  line: number;
  text: string;
}

/**
 * Tasks whose own files mention this task's id — the backlinks nobody had to
 * write. Only real ids, as whole words, so prose cannot fake one.
 */
export function mentionedBy(store: Store, task: Task, tasks = store.loadTasks()): Mention[] {
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${task.meta.id}(?![\\p{L}\\p{N}])`, 'u');
  // a hash id is looked up in each task's cached index of the ids it names;
  // anything else (a pre-v6 number) is searched for in the text, as it always was
  const index = HASH_ID.test(task.meta.id) ? mentionIndex(store) : null;
  const out: Mention[] = [];
  for (const other of [...tasks].sort(byRecency)) {
    if (other.meta.id === task.meta.id) continue;
    const named = index?.get(other.dir);
    if (named) {
      const hit = named[task.meta.id];
      if (hit) out.push({ task: other, file: mentionFiles(other.dir)[hit[0]], line: hit[1], text: hit[2] });
      continue;
    }
    const first = firstMention(other.dir, (l) => re.test(l));
    if (first) out.push({ task: other, ...first });
  }
  return out;
}

/** the shape of an id since store v6: 8 of store.ID_ALPHABET — no vowels, so prose never forms one */
const HASH_ID = /^[23456789bcdfghjkmnpqrstvwxyz]{8}$/;
const HASH_TOKEN = /(?<![\p{L}\p{N}])[23456789bcdfghjkmnpqrstvwxyz]{8}(?![\p{L}\p{N}])/gu;

/** where mentionedBy looks, in the order it looks */
function mentionFiles(dir: string): string[] {
  return [taskFile(dir), stepsFile(dir), specFile(dir), planFile(dir), compactedFile(dir)];
}

/** the lines of each file mentionedBy reads — the steps files as their record renders them */
function mentionTexts(dir: string): (string[] | null)[] {
  const texts = stepsTexts(dir);
  return mentionFiles(dir).map((file) =>
    file === stepsFile(dir) ? (texts.steps?.split('\n') ?? null) : file === compactedFile(dir) ? (texts.compacted?.split('\n') ?? null) : readLines(file),
  );
}

/** the first line, in file order, that `hit` accepts */
function firstMention(dir: string, hit: (line: string) => boolean): { file: string; line: number; text: string } | null {
  const files = mentionFiles(dir);
  const texts = mentionTexts(dir);
  for (let i = 0; i < files.length; i++) {
    const lines = texts[i];
    const k = lines?.findIndex(hit) ?? -1;
    if (k >= 0) return { file: files[i], line: k + 1, text: lines![k].trim() };
  }
  return null;
}

/** id → [file index, 1-based line, the line] of its first mention, own id left out */
type Named = Record<string, [number, number, string]>;

function namedIds(dir: string, task: Task | null): Named {
  const out: Named = {};
  const texts = mentionTexts(dir);
  texts.forEach((lines, i) => {
    lines?.forEach((l, k) => {
      for (const m of l.matchAll(HASH_TOKEN)) {
        if (m[0] !== task?.meta.id && !Object.prototype.hasOwnProperty.call(out, m[0])) out[m[0]] = [i, k + 1, l.trim()];
      }
    });
  });
  return out;
}

function isNamed(v: unknown): boolean {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  return Object.values(v).every(
    (x) => Array.isArray(x) && x.length === 3 && Number.isInteger(x[0]) && x[0] >= 0 && x[0] < 5 && Number.isInteger(x[1]) && typeof x[2] === 'string',
  );
}

function mentionIndex(store: Store): Map<string, Named> {
  return derived(store, 'mentions', namedIds, isNamed);
}

export interface WhyReport {
  file: string;
  /** the file's earlier names through git renames: steps that recorded those count as this file's */
  renamedFrom: string[];
  /** tasks whose steps recorded the file, newest work first */
  touched: { task: Task; entries: LogEntry[] }[];
  commits: (FileCommit & { tasks: string[] })[];
  /** prose naming the file outside those step records */
  prose: RecallHit[];
}

/**
 * "Who changed this, and why" for one file: the steps that recorded it, the
 * commits that touched it mapped back to tasks, and prose that names it.
 * A commit maps through a `Dolly-Task: <id>` trailer, or a known id anywhere
 * in its message — never through timing or file overlap guesses.
 */
export function why(store: Store, file: string, cwd = process.cwd()): WhyReport {
  // as typed — from a subdirectory, in another case, through a symlink — to
  // the one spelling steps record
  const rel = typedFile(store.project, cwd, file, recordedFiles(store)) || file;
  const history = fileHistory(store.project, rel);
  const renamedFrom = history.names.filter((p) => p !== rel);
  const names = new Set([rel, ...renamedFrom]);
  const tasks = store.loadTasks();
  const touched: WhyReport['touched'] = [];
  for (const task of tasks) {
    const log = parseLog(task).filter((e) => e.kind === 'step');
    // a log line names LOG_FILES files then "+N more"; the step block has them all
    const blocks = new Set(
      stepEntries(task.dir, { compacted: true })
        .filter((b) => b.files.some((f) => names.has(f)))
        .map((b) => b.id),
    );
    const entries = log.filter((e) => e.files.some((f) => names.has(f)) || (e.ref !== undefined && blocks.has(e.ref)));
    if (entries.length) touched.push({ task, entries });
  }
  const newest = (t: WhyReport['touched'][number]) => t.entries[t.entries.length - 1].at;
  touched.sort((a, b) => (newest(a) < newest(b) ? 1 : -1));

  const ids = new Set(tasks.map((t) => t.meta.id));
  const commits = history.commits.map((c) => {
    const found = new Set<string>();
    for (const m of c.body.matchAll(/^Dolly-Task:\s*(.+)$/gim)) {
      for (const id of m[1].split(/[\s,]+/)) if (id) found.add(id);
    }
    for (const m of `${c.subject}\n${c.body}`.matchAll(/(?<![\p{L}\p{N}])[\p{L}\p{N}]{8}(?![\p{L}\p{N}])/gu)) {
      if (ids.has(m[0])) found.add(m[0]);
    }
    return { ...c, tasks: [...found] };
  });

  const base = path.posix.basename(rel).toLowerCase();
  const prose = recall([store], rel, { kinds: ['task', 'step', 'spec', 'plan', 'dream', 'project'] })
    .hits.filter((h) => h.snippet.toLowerCase().includes(base) && !/^- files:/.test(h.snippet))
    .slice(0, 5);
  return { file: rel, renamedFrom, touched, commits, prose };
}

export interface Similar {
  task: Task;
  words: string[];
}

/**
 * Tasks whose prose — not just their title — already covers most of a new
 * title's words. A hint to look before duplicating, never a verdict.
 */
export function similarTasks(store: Store, title: string, excludeId?: string, max = 5): Similar[] {
  const q = parseQuery(title);
  if (q.groups.length < 2) return [];
  const units = storeUnits(store).filter((u) => u.task && u.task.meta.id !== excludeId);
  const best = new Map<string, Similar & { score: number }>();
  for (const { unit: u, score: s } of score(units, q).scored) {
    const toks = new Set(unitTokens(u));
    const words = q.groups.filter((g) => [...g.terms.keys()].some((t) => toks.has(t))).map((g) => g.word);
    if (words.length < Math.max(2, Math.ceil(q.groups.length * 0.6))) continue;
    const id = u.task!.meta.id;
    const cur = best.get(id);
    if (!cur || s > cur.score) best.set(id, { task: u.task!, words, score: s });
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, max);
}
