/**
 * Shape checks for what dolly reads back from the store.
 *
 * Everything under `.dolly/` arrived through git, often from someone else's
 * machine: a merge, a hand edit, a crash, a teammate on a newer dolly. A
 * value dolly then trusts as an id builds a path; one it trusts as an array
 * gets `.includes` called on it. So every event, record and folded meta is
 * checked on read, and anything malformed is skipped and REPORTED — one bad
 * line costs that line, never the task, and one bad task never the store.
 *
 * Each check returns why a value is unusable, or null.
 */
/** hash ids since store v6 (8 of ID_ALPHABET); short sequential numbers before */
export const TASK_ID = /^(?:[0-9a-z]{8}|\d{1,6})$/;

export function isTaskId(v: unknown): v is string {
  return typeof v === 'string' && TASK_ID.test(v);
}

/**
 * A step block id: `0013`, `0013-alice` (v8), `0013-alice~k3x9` (v10) — or
 * whatever an older steps.md held, so the v10 migration can import it. It
 * sits inside an HTML comment marker and a `steps.md#id` ref, so: no
 * whitespace, no `>`, nothing but these characters.
 */
export const STEP_ID = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,95}$/;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;

const isStr = (v: unknown): v is string => typeof v === 'string';
const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isTime = (v: unknown): v is string => isStr(v) && Number.isFinite(Date.parse(v));
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** a status is a word dolly prints and compares, never prose */
export function statusProblem(v: unknown): string | null {
  if (!isStr(v) || !v.trim()) return 'status is not a non-empty string';
  if (v.length > 64 || CONTROL.test(v) || /\n/.test(v)) return 'status holds control characters or is too long';
  return null;
}

export function metaProblem(m: unknown): string | null {
  if (!isObj(m)) return 'meta is not an object';
  if (!isTaskId(m.id)) return `id ${JSON.stringify(m.id)} is not a task id`;
  for (const k of ['slug', 'title', 'owner'] as const) {
    if (!isStr(m[k])) return `${k} is not a string`;
    if (/[\r\n]/.test(m[k] as string)) return `${k} spans lines`;
  }
  const s = statusProblem(m.status);
  if (s) return s;
  for (const k of ['collaborators', 'tags', 'sessions'] as const) {
    if (m[k] !== undefined && !isStrArray(m[k])) return `${k} is not a list of strings`;
  }
  if (!isStrArray(m.collaborators)) return 'collaborators is not a list of strings';
  if (!isStrArray(m.tags)) return 'tags is not a list of strings';
  for (const k of ['steps', 'spec_version'] as const) if (!isCount(m[k])) return `${k} is not a count`;
  for (const k of ['created', 'updated'] as const) if (!isStr(m[k])) return `${k} is not a string`;
  if (m.digest !== undefined && !isStr(m.digest)) return 'digest is not a string';
  return null;
}

/** newest event format this dolly writes and folds */
export const EVENT_VERSION = 2;

const SCALAR_KEYS = ['id', 'title', 'slug', 'status', 'owner', 'created', 'digest'];

export function eventProblem(e: unknown): string | null {
  if (!isObj(e)) return 'not a JSON object';
  if (e.v !== 1 && e.v !== 2) {
    return typeof e.v === 'number' && e.v > EVENT_VERSION ? `event format v${e.v} is from a newer dolly` : 'no event version';
  }
  if (!isTime(e.at)) return '`at` is not a timestamp';
  if (!isStr(e.by)) return '`by` is not a string';
  if (e.v === 2 && !e.base && !(Number.isInteger(e.c) && (e.c as number) > 0)) return 'v2 event without a logical clock `c`';
  if (e.base !== undefined) {
    if (!isObj(e.base)) return 'base is not an object';
    const m = metaProblem(e.base.meta);
    if (m) return `base.meta: ${m}`;
    if (!isStr(e.base.body)) return 'base.body is not a string';
  }
  if (e.set !== undefined) {
    if (!isObj(e.set)) return 'set is not an object';
    for (const k of SCALAR_KEYS) if (e.set[k] !== undefined && !isStr(e.set[k])) return `set.${k} is not a string`;
    if (e.set.id !== undefined && !isTaskId(e.set.id)) return `set.id ${JSON.stringify(e.set.id)} is not a task id`;
    if (e.set.status !== undefined && statusProblem(e.set.status)) return `set.status: ${statusProblem(e.set.status)}`;
    if (e.set.tags !== undefined && !isStrArray(e.set.tags)) return 'set.tags is not a list of strings';
  }
  if (e.add !== undefined) {
    if (!isObj(e.add)) return 'add is not an object';
    for (const k of ['collaborators', 'sessions']) if (e.add[k] !== undefined && !isStrArray(e.add[k])) return `add.${k} is not a list of strings`;
  }
  if (e.inc !== undefined) {
    if (!isObj(e.inc)) return 'inc is not an object';
    for (const k of ['steps', 'spec_version']) {
      if (e.inc[k] !== undefined && !(typeof e.inc[k] === 'number' && Number.isInteger(e.inc[k]))) return `inc.${k} is not a whole number`;
    }
  }
  if (e.spec !== undefined && !(Number.isInteger(e.spec) && (e.spec as number) > 0)) return 'spec is not a version number';
  for (const k of ['lead', 'log', 'body']) if (e[k] !== undefined && !isStr(e[k])) return `${k} is not a string`;
  if (e.sec !== undefined) {
    if (!isObj(e.sec)) return 'sec is not an object';
    for (const [k, v] of Object.entries(e.sec)) if (!isStr(v)) return `sec.${k} is not a string`;
  }
  if (e.crit !== undefined) {
    if (!Array.isArray(e.crit)) return 'crit is not a list';
    for (const c of e.crit) if (critOpProblem(c)) return `crit holds a malformed entry: ${critOpProblem(c)}`;
  }
  return null;
}

const isNth = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;

/** one criteria op: a flip `{text, nth, checked}`, a drop `{drop, nth}` or an append `{add, checked?}` */
function critOpProblem(c: unknown): string | null {
  if (!isObj(c)) return 'not an object';
  const kinds = ['text', 'drop', 'add'].filter((k) => c[k] !== undefined);
  if (kinds.length !== 1) return 'names none or several of text / drop / add';
  if (c.text !== undefined) {
    return isStr(c.text) && isNth(c.nth) && typeof c.checked === 'boolean' ? null : 'a flip needs text, nth and checked';
  }
  if (c.drop !== undefined) return isStr(c.drop) && isNth(c.nth) ? null : 'a drop needs its text and nth';
  // the text becomes a line of task.md: a line break in it would write a
  // second line — or a `## ` section — that no event said
  if (!isStr(c.add) || /[\r\n]/.test(c.add)) return 'an add needs one line of text';
  return c.checked === undefined || typeof c.checked === 'boolean' ? null : 'checked is not a boolean';
}

/** a record of `context/steps.jsonl` */
export function stepRecordProblem(r: unknown): string | null {
  if (!isObj(r)) return 'not a JSON object';
  if (r.v !== 1) return typeof r.v === 'number' && r.v > 1 ? `record format v${r.v} is from a newer dolly` : 'no record version';
  if (!isStr(r.at)) return '`at` is not a string';
  if (!isStr(r.by)) return '`by` is not a string';
  switch (r.kind) {
    case 'head':
      if (r.file !== 'steps' && r.file !== 'compacted') return 'head names no file';
      if (!isStr(r.text)) return 'head has no text';
      return null;
    case 'step':
    case 'rollup':
      if (!isStr(r.id) || !STEP_ID.test(r.id)) return `id ${JSON.stringify(r.id)} is not a step id`;
      if (!isCount(r.n)) return 'n is not a step number';
      if (!isStr(r.text)) return 'text is not a string';
      if (r.files !== undefined && !isStrArray(r.files)) return 'files is not a list of strings';
      if (r.covers !== undefined && !isStrArray(r.covers)) return 'covers is not a list of strings';
      for (const k of ['source', 'status']) if (r[k] !== undefined && !isStr(r[k])) return `${k} is not a string`;
      return null;
    case 'moved':
      return isStrArray(r.covers) ? null : 'covers is not a list of strings';
    case 'drop':
      if (!isStrArray(r.ids)) return 'ids is not a list of strings';
      return r.note === undefined || isStr(r.note) ? null : 'note is not a string';
    default:
      return `unknown record kind ${JSON.stringify(r.kind)}`;
  }
}
