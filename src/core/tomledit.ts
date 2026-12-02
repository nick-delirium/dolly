/**
 * dolly's `# dolly:start` … `# dolly:end` block in files whose comments start
 * with `#` and that someone else owns: Codex's `~/.codex/config.toml`, and a
 * git hook script (`dolly install git-hooks`). Both are edited as text, by
 * those two marker lines, and only ever inside them.
 *
 * TOML: Codex rejects the whole file on one TOML error, so the one thing this
 * must never do is define `mcp_servers.dolly` twice. A string search for
 * `[mcp_servers.dolly]` missed every other spelling — `[mcp_servers."dolly"]`,
 * dotted keys, an inline `mcp_servers = { … }` — and appended a second table.
 * This reads the file line by line, as TOML does (strings, multi-line strings
 * and arrays included), and answers only what install and uninstall need: is
 * dolly's marker block there, is dolly defined anywhere else, and can a table
 * be appended. When it cannot tell, it says so and nothing is written.
 *
 * Shell: the block goes right under the shebang, before the script's own
 * lines, so it never changes how the script exits or what it runs — appended
 * at the end it would replace the exit status of a check the user's last line
 * makes. Only the marker lines are matched; a marker without its partner, or
 * two blocks, is refused rather than guessed at.
 */

export const TOML_START = '# dolly:start';
export const TOML_END = '# dolly:end';
/** the same two lines mark dolly's block in a shell script */
export const SHELL_START = TOML_START;
export const SHELL_END = TOML_END;

export function tomlBlock(command = 'dolly'): string {
  return [TOML_START, '[mcp_servers.dolly]', `command = ${JSON.stringify(command)}`, 'args = ["mcp"]', TOML_END].join('\n');
}

export type TomlState =
  /** dolly's own block: `start`..`end` spans both marker lines */
  | { kind: 'block'; start: number; end: number; text: string; tail: boolean }
  | { kind: 'none' }
  /** a marker without its partner, or dolly defined outside the markers, or unreadable */
  | { kind: 'refuse'; why: string };

interface Line {
  text: string;
  start: number;
  end: number;
}

function lines(src: string): Line[] {
  const out: Line[] = [];
  let at = 0;
  for (const text of src.split('\n')) {
    out.push({ text, start: at, end: at + text.length });
    at += text.length + 1;
  }
  return out;
}

/** dotted key → its segments; null when it is not a key TOML would accept */
function keyPath(raw: string): string[] | null {
  const out: string[] = [];
  let i = 0;
  const s = raw.trim();
  if (!s) return null;
  while (i < s.length) {
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (s[i] === '"') {
      let j = i + 1;
      let v = '';
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '\\') {
          j++;
          const e = s[j];
          v += e === 'n' ? '\n' : e === 't' ? '\t' : e === 'u' || e === 'U' ? '\u0000' : e;
          continue;
        }
        v += s[j];
      }
      if (s[j] !== '"') return null;
      out.push(v);
      i = j + 1;
    } else if (s[i] === "'") {
      const j = s.indexOf("'", i + 1);
      if (j === -1) return null;
      out.push(s.slice(i + 1, j));
      i = j + 1;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(s.slice(i));
      if (!m) return null;
      out.push(m[0]);
      i += m[0].length;
    }
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (i >= s.length) break;
    if (s[i] !== '.') return null;
    i++;
  }
  return out;
}

/**
 * Scan one line's code: where its comment starts, which multi-line string it
 * leaves open, and how far it moves array nesting. String-aware.
 */
function scan(text: string, open: string | null, depth: number): { code: string; open: string | null; depth: number } {
  let code = '';
  let i = 0;
  if (open) {
    const close = text.indexOf(open);
    if (close === -1) return { code: '', open, depth };
    i = close + 3;
    open = null;
  }
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === '#') break;
    if (text.startsWith('"""', i) || text.startsWith("'''", i)) {
      const q = text.slice(i, i + 3);
      const close = text.indexOf(q, i + 3);
      code += '""';
      if (close === -1) return { code, open: q, depth };
      i = close + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += c === '"' && text[j] === '\\' ? 2 : 1;
      code += text.slice(i, j + 1);
      i = j;
      continue;
    }
    if (depth > 0 || code.includes('=')) {
      if (c === '[') depth++;
      else if (c === ']') depth = Math.max(0, depth - 1);
    }
    code += c;
  }
  return { code, open, depth };
}

/** what config.toml holds of dolly, as far as it can be told safely */
export function tomlState(src: string): TomlState {
  const ls = lines(src);
  let open: string | null = null;
  let depth = 0;
  let table: string[] = [];
  let blockStart = -1;
  let blockEnd = -1;
  let inBlock = false;
  let afterBlock = false;
  let tail = false;
  for (let n = 0; n < ls.length; n++) {
    const l = ls[n];
    const wasOpen = open !== null || depth > 0;
    if (!wasOpen && l.text.trim() === TOML_START) {
      if (blockStart !== -1) return { kind: 'refuse', why: `two "${TOML_START}" markers` };
      blockStart = n;
      inBlock = true;
      continue;
    }
    if (!wasOpen && l.text.trim() === TOML_END) {
      if (!inBlock) return { kind: 'refuse', why: `"${TOML_END}" with no "${TOML_START}" before it — restore the start marker by hand` };
      blockEnd = n;
      inBlock = false;
      afterBlock = true;
      continue;
    }
    const s = scan(l.text, open, depth);
    open = s.open;
    depth = s.depth;
    if (wasOpen || inBlock) continue;
    const code = s.code.trim();
    if (!code) continue;
    const header = /^\[(\[)?\s*(.*?)\s*\](\])?$/.exec(code);
    if (header && !code.includes('=')) {
      afterBlock = false;
      const p = keyPath(header[2]);
      if (!p) return { kind: 'refuse', why: `cannot read the table header on line ${n + 1}` };
      if (p[0] === 'mcp_servers' && (p[1] === 'dolly' || (p.length === 1 && header[1]))) {
        return { kind: 'refuse', why: `mcp_servers.dolly is already defined on line ${n + 1}, outside dolly's markers — left as is` };
      }
      table = p;
      continue;
    }
    const eq = code.indexOf('=');
    if (eq === -1) return { kind: 'refuse', why: `cannot read line ${n + 1}` };
    // a key right after dolly's end marker still belongs to dolly's table
    if (afterBlock) tail = true;
    const k = keyPath(code.slice(0, eq));
    if (!k) return { kind: 'refuse', why: `cannot read the key on line ${n + 1}` };
    const full = [...table, ...k];
    if (full[0] === 'mcp_servers' && (full[1] === 'dolly' || full.length === 1)) {
      return {
        kind: 'refuse',
        why:
          full.length === 1
            ? `mcp_servers is set inline on line ${n + 1} — add dolly = { command = "dolly", args = ["mcp"] } to it by hand`
            : `mcp_servers.dolly is already defined on line ${n + 1}, outside dolly's markers — left as is`,
      };
    }
  }
  if (open) return { kind: 'refuse', why: 'a multi-line string never closes' };
  if (inBlock) return { kind: 'refuse', why: `"${TOML_START}" with no "${TOML_END}" after it — restore the end marker by hand` };
  if (blockStart === -1) return { kind: 'none' };
  const start = ls[blockStart].start;
  const end = ls[blockEnd].end;
  return { kind: 'block', start, end, text: src.slice(start, end), tail };
}

/** `src` with dolly's block written in (replacing its own), or the reason it cannot be */
export function setTomlBlock(src: string, block = tomlBlock()): { text: string } | { refuse: string } {
  const st = tomlState(src);
  if (st.kind === 'refuse') return { refuse: st.why };
  if (st.kind === 'block') return { text: src.slice(0, st.start) + block + src.slice(st.end) };
  const sep = src === '' ? '' : src.endsWith('\n\n') ? '' : src.endsWith('\n') ? '\n' : '\n\n';
  return { text: `${src}${sep}${block}\n` };
}

/** `src` without dolly's block; unchanged when there is none */
export function removeTomlBlock(src: string): { text: string } | { refuse: string } {
  const st = tomlState(src);
  if (st.kind === 'refuse') return { refuse: st.why };
  if (st.kind === 'none') return { text: src };
  if (st.tail) return { refuse: "keys follow dolly's end marker and belong to its table — remove the block by hand" };
  const before = src.slice(0, st.start).replace(/\n{2,}$/, '\n');
  const after = src.slice(st.end).replace(/^\n/, '');
  return { text: before === '\n' ? after : before + after };
}

/* --------------------------------- shell --------------------------------- */

export type MarkerState =
  /** dolly's own block: `start`..`end` spans both marker lines */
  | { kind: 'block'; start: number; end: number; text: string }
  | { kind: 'none' }
  | { kind: 'refuse'; why: string };

/** dolly's marker block in a `#`-comment script, by its marker lines alone */
export function shellState(src: string): MarkerState {
  const ls = lines(src);
  let start = -1;
  let end = -1;
  for (let n = 0; n < ls.length; n++) {
    const t = ls[n].text.trim();
    if (t === SHELL_START) {
      if (start !== -1) return { kind: 'refuse', why: `two "${SHELL_START}" markers` };
      start = n;
    } else if (t === SHELL_END) {
      if (start === -1 || end !== -1) return { kind: 'refuse', why: `"${SHELL_END}" with no "${SHELL_START}" before it — restore the start marker by hand` };
      end = n;
    }
  }
  if (start === -1) return { kind: 'none' };
  if (end === -1) return { kind: 'refuse', why: `"${SHELL_START}" with no "${SHELL_END}" after it — restore the end marker by hand` };
  return { kind: 'block', start: ls[start].start, end: ls[end].end, text: src.slice(ls[start].start, ls[end].end) };
}

/** `src` with dolly's block written in: in place of its own, else right under the shebang */
export function setShellBlock(src: string, block: string): { text: string } | { refuse: string } {
  const st = shellState(src);
  if (st.kind === 'refuse') return { refuse: st.why };
  if (st.kind === 'block') return { text: src.slice(0, st.start) + block + src.slice(st.end) };
  if (!src.startsWith('#!')) return { text: `${block}\n${src}` };
  const nl = src.indexOf('\n');
  if (nl === -1) return { text: `${src}\n${block}\n` };
  return { text: `${src.slice(0, nl + 1)}${block}\n${src.slice(nl + 1)}` };
}

/** `src` without dolly's block, exactly as it was put in; unchanged when there is none */
export function removeShellBlock(src: string): { text: string } | { refuse: string } {
  const st = shellState(src);
  if (st.kind === 'refuse') return { refuse: st.why };
  if (st.kind === 'none') return { text: src };
  const after = src.slice(st.end);
  return { text: src.slice(0, st.start) + (after.startsWith('\n') ? after.slice(1) : after) };
}
