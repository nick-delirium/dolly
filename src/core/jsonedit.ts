/**
 * Edit a JSON file the user owns without reformatting it.
 *
 * `JSON.stringify` of a changed config rewrote every line of it: a settings
 * file indented with four spaces, a hand-ordered `~/.claude.json`, a compact
 * one-liner all came back re-indented, so the diff of adding one MCP entry
 * was the whole file. This patches the original text instead: whatever the
 * new value shares with the old keeps its exact bytes — separators and
 * indentation included — and only the members and items that changed are
 * re-emitted, in the style of their surroundings.
 *
 * Input must already be valid JSON (callers read it with readJsonForUpdate,
 * which refuses anything else). Pure: text in, text out.
 */

type Node = Container | Leaf;
interface Span {
  start: number;
  end: number;
}
interface Container extends Span {
  t: 'obj' | 'arr';
  entries: Entry[];
}
interface Leaf extends Span {
  t: 'leaf';
}
interface Entry {
  /** where the entry begins: its key for a member, its value for an item */
  start: number;
  key?: string;
  node: Node;
}

function parse(text: string): Node {
  let i = 0;
  const ws = () => {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++;
  };
  const expect = (c: string) => {
    if (text[i] !== c) throw new Error(`json: expected ${c} at ${i}`);
    i++;
  };
  const str = (): string => {
    const s = i;
    expect('"');
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    expect('"');
    return JSON.parse(text.slice(s, i)) as string;
  };
  const value = (): Node => {
    ws();
    const start = i;
    const c = text[i];
    if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']';
      i++;
      const entries: Entry[] = [];
      ws();
      if (text[i] === close) {
        i++;
        return { t: c === '{' ? 'obj' : 'arr', start, end: i, entries };
      }
      for (;;) {
        ws();
        if (c === '{') {
          const ks = i;
          const key = str();
          ws();
          expect(':');
          entries.push({ start: ks, key, node: value() });
        } else {
          const node = value();
          entries.push({ start: node.start, node });
        }
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        expect(close);
        return { t: c === '{' ? 'obj' : 'arr', start, end: i, entries };
      }
    }
    if (c === '"') {
      str();
      return { t: 'leaf', start, end: i };
    }
    while (i < text.length && !',]} \t\n\r'.includes(text[i])) i++;
    if (i === start) throw new Error(`json: unexpected ${c ?? 'end'} at ${i}`);
    return { t: 'leaf', start, end: i };
  };
  return value();
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const has = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k);

export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => jsonEqual(x, b[i]));
  }
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    return ka.every((k) => has(b, k) && jsonEqual(a[k], b[k]));
  }
  return false;
}

interface Style {
  text: string;
  unit: string;
  /** the file spans lines: new containers are laid out over lines too */
  multi: boolean;
}

/** the indentation unit the file already uses: its smallest non-empty line indent */
function indentUnit(text: string): string {
  let best: string | null = null;
  for (const m of text.matchAll(/\n([ \t]+)\S/g)) {
    if (best === null || m[1].length < best.length) best = m[1];
  }
  return best ?? '  ';
}

function lineIndent(text: string, pos: number): string {
  const s = text.lastIndexOf('\n', pos - 1) + 1;
  return /^[ \t]*/.exec(text.slice(s, pos))![0];
}

function fmt(v: unknown, indent: string, st: Style): string {
  if (!st.multi) return JSON.stringify(v);
  return JSON.stringify(v, null, st.unit).replace(/\n/g, `\n${indent}`);
}

interface Out {
  /** the original entry this one stands in, if any: its separators are reused */
  orig?: number;
  text: string;
}

/** the container's interior rebuilt from entries, keeping every original separator it can */
function container(node: Container, out: Out[], st: Style): string {
  const [open, close] = node.t === 'obj' ? ['{', '}'] : ['[', ']'];
  const { text } = st;
  const entries = node.entries;
  if (!out.length) return open + close;
  if (!entries.length) {
    if (!st.multi) return `${open}${out.map((o) => o.text).join(', ')}${close}`;
    const ind = lineIndent(text, node.start);
    return `${open}\n${out.map((o) => `${ind}${st.unit}${o.text}`).join(',\n')}\n${ind}${close}`;
  }
  const lead = text.slice(node.start + 1, entries[0].start);
  const trail = text.slice(entries[entries.length - 1].node.end, node.end - 1);
  const sepAfter = (idx: number): string | null => (idx < entries.length - 1 ? text.slice(entries[idx].node.end, entries[idx + 1].start) : null);
  const fallback = sepAfter(0) ?? (lead.includes('\n') ? `,${lead}` : ', ');
  let s = open + lead;
  out.forEach((o, j) => {
    if (j > 0) {
      const prev = out[j - 1];
      s += (prev.orig !== undefined ? sepAfter(prev.orig) : null) ?? fallback;
    }
    s += o.text;
  });
  return s + trail + close;
}

/** where a new entry of this container starts its lines */
function entryIndent(node: Container, st: Style): string {
  const first = node.entries[0];
  if (first) {
    const lead = st.text.slice(node.start + 1, first.start);
    if (lead.includes('\n')) return lead.slice(lead.lastIndexOf('\n') + 1);
    return lineIndent(st.text, first.start);
  }
  return lineIndent(st.text, node.start) + st.unit;
}

function colonOf(node: Container, st: Style): string {
  const e = node.entries[0];
  if (!e) return ': ';
  const after = st.text.slice(e.start, e.node.start);
  const m = /"\s*(:\s*)$/.exec(after);
  return m ? m[1] : ': ';
}

function render(node: Node, before: unknown, after: unknown, st: Style): string {
  const orig = st.text.slice(node.start, node.end);
  if (jsonEqual(before, after)) return orig;
  if (node.t === 'obj' && isObj(before) && isObj(after)) return renderObj(node, before, after, st);
  if (node.t === 'arr' && Array.isArray(before) && Array.isArray(after)) return renderArr(node, before, after, st);
  return fmt(after, lineIndent(st.text, node.start), st);
}

/** a container written on one line keeps new entries on it */
function styleIn(node: Container, st: Style): Style {
  return node.entries.length && !st.text.slice(node.start, node.end).includes('\n') ? { ...st, multi: false } : st;
}

function renderObj(node: Container, before: Record<string, unknown>, after: Record<string, unknown>, st: Style): string {
  const own = styleIn(node, st);
  const out: Out[] = [];
  // a repeated key: JSON.parse keeps the last one, so that is the one edited
  const last = new Map<string, number>();
  node.entries.forEach((e, i) => last.set(e.key!, i));
  node.entries.forEach((e, i) => {
    const k = e.key!;
    if (!has(after, k)) return;
    const head = st.text.slice(e.start, e.node.start);
    if (last.get(k) !== i) {
      out.push({ orig: i, text: st.text.slice(e.start, e.node.end) });
      return;
    }
    out.push({ orig: i, text: head + render(e.node, before[k], after[k], st) });
  });
  const ind = entryIndent(node, st);
  const colon = colonOf(node, st);
  for (const k of Object.keys(after)) {
    if (has(before, k)) continue;
    out.push({ text: `${JSON.stringify(k)}${colon}${fmt(after[k], ind, own)}` });
  }
  return container(node, out, st);
}

/**
 * Items matched by a longest common subsequence of equal values; what lies
 * between two matches is paired up in order (an item that changed), and the
 * rest was removed or added there.
 */
function renderArr(node: Container, before: unknown[], after: unknown[], st: Style): string {
  const n = before.length;
  const m = after.length;
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[i][j] = jsonEqual(before[i], after[j]) ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    }
  }
  const anchors: [number, number][] = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (jsonEqual(before[i], after[j])) {
      anchors.push([i, j]);
      i++;
      j++;
    } else if (L[i + 1][j] >= L[i][j + 1]) i++;
    else j++;
  }
  anchors.push([n, m]);
  const ind = entryIndent(node, st);
  const own = styleIn(node, st);
  const out: Out[] = [];
  let bi = 0;
  let aj = 0;
  for (const [ai, aj2] of anchors) {
    const gapB = ai - bi;
    const gapA = aj2 - aj;
    const pairs = Math.min(gapB, gapA);
    for (let p = 0; p < pairs; p++) {
      const e = node.entries[bi + p];
      out.push({ orig: bi + p, text: render(e.node, before[bi + p], after[aj + p], st) });
    }
    for (let q = pairs; q < gapA; q++) out.push({ text: fmt(after[aj + q], ind, own) });
    if (ai < n) out.push({ orig: ai, text: st.text.slice(node.entries[ai].start, node.entries[ai].node.end) });
    bi = ai + 1;
    aj = aj2 + 1;
  }
  return container(node, out, st);
}

/**
 * `text` (valid JSON) changed to hold `after`, every byte the change does not
 * need to touch left as it was.
 */
export function patchJsonText(text: string, after: unknown): string {
  const root = parse(text);
  const before = JSON.parse(text) as unknown;
  const body = text.slice(root.start, root.end);
  const st: Style = { text, unit: indentUnit(text), multi: body.includes('\n') || (root.t !== 'leaf' && (root as Container).entries.length === 0) };
  return text.slice(0, root.start) + render(root, before, after, st) + text.slice(root.end);
}
