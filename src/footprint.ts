/**
 * dolly's footprint outside its store: every file `dolly install` writes into
 * a project or the user's config, written, checked and recorded one way.
 *
 * Five kinds of write, and what dolly may do with each:
 *  - file  — the whole file is dolly's (a skill, a command, a plugin). It is
 *    replaced or removed only when its bytes are provably dolly's: what the
 *    manifest says dolly left there, what dolly ≤1.0 shipped (core/shipped.ts),
 *    or exactly what this dolly would write. Anything else is a person's edit
 *    or a person's file: overwritten only at a path dolly writes by exact name,
 *    and then only after a backup; never pruned.
 *  - block — the instruction block between `<!-- dolly:instructions -->`
 *    markers in a file the user owns (CLAUDE.md, AGENTS.md…).
 *  - json  — named keys and hook entries in a JSON config the user owns,
 *    patched in place (core/jsonedit.ts) so the rest keeps its bytes.
 *  - toml  — dolly's marker block in Codex's config.toml (core/tomledit.ts).
 *  - script — dolly's marker block in a shell script: the commit-msg hook
 *    `dolly install git-hooks` writes, or adds its lines to (core/tomledit.ts).
 * Every write is atomic and keeps the file's mode; a file dolly changes that
 * it cannot prove it wrote is backed up first; a shared file's state before
 * dolly first touched it is kept so uninstall can restore it byte for byte.
 *
 * A dry run computes every state and writes nothing. Each operation also
 * leaves an {@link Item} — the same data `dolly doctor` reports from and
 * `dolly uninstall` plans from — so the three can never disagree about where
 * dolly's files are.
 */
import fs from 'node:fs';
import path from 'node:path';
import { JsonFileError, exists, hashText, isDir, readJsonForUpdate, writeText } from './core/fsx.js';
import { jsonEqual, patchJsonText } from './core/jsonedit.js';
import {
  backupMove,
  backupText,
  inside,
  keyOf,
  readManifest,
  updateManifest,
  type Before,
  type FileEntry,
  type FileKind,
  type InstallRecord,
  type JsonPart,
  type Manifest,
  type Scope,
} from './core/manifest.js';
import { getBlock, setBlock } from './core/md.js';
import { VERSION } from './core/pkg.js';
import { knownOldBlock, shippedBefore } from './core/shipped.js';
import { setShellBlock, setTomlBlock, shellState, tomlState } from './core/tomledit.js';
import { cmpSemver } from './core/update.js';
import { REMOVED_IN_BLOCKS, readStamp } from './templates/instructions.js';

export type State =
  /** not there */
  | 'missing'
  /** exactly what this dolly writes */
  | 'current'
  /** an older dolly's, provably: replaced freely */
  | 'stale'
  /** written by a newer dolly: left alone */
  | 'newer'
  /** at dolly's path but not bytes dolly can account for: a person's edit */
  | 'edited'
  /** could not be read or edited safely: skipped with the reason */
  | 'refused'
  /** in a dolly directory, no longer shipped */
  | 'extra';

/** a JSON key dolly sets, and what it sets there when nothing was */
export interface KeySpec {
  path: string[];
  fresh: unknown;
}

export interface HookSpec {
  event: string;
  command: string;
}

/** one path an install touches (or would): what is there, relative to what this dolly writes */
export interface Item {
  agent: string;
  scope: Scope;
  path: string;
  kind: FileKind;
  state: State;
  /** file: the bytes dolly writes; block: the block body */
  want?: string;
  /** file: what is there now is dolly's (written, shipped, or identical) */
  owned?: boolean;
  root?: string;
  keys?: KeySpec[];
  hooks?: HookSpec[];
  /** block: the version stamped in what is there */
  from?: string | null;
  why?: string;
}

function readOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function valueAt(obj: unknown, keys: string[]): unknown {
  let cur: unknown = obj;
  for (const k of keys) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur) || !Object.prototype.hasOwnProperty.call(cur, k)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

/** every hook command registered for `event` in a Claude-style settings object */
export function hookCommands(cfg: unknown, event: string): string[] {
  const groups = valueAt(cfg, ['hooks', event]);
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : [])).map((h: any) => h?.command).filter((c: unknown): c is string => typeof c === 'string');
}

/** what wording a block teaches that no longer works */
export function removedWording(text: string): string | undefined {
  const hits = REMOVED_IN_BLOCKS.filter(([needle]) => text.includes(needle)).map(([, what]) => what);
  return hits.length ? hits.join('; ') : undefined;
}

export class Footprint {
  readonly items: Item[] = [];
  readonly manifestError: string | null;
  private readonly manifest: Manifest;
  private readonly sets = new Map<string, FileEntry>();
  private readonly dels = new Set<string>();
  private readonly records: InstallRecord[] = [];
  private readonly backedUp = new Set<string>();
  /** directories a write of this run created, per file */
  private readonly made = new Map<string, string[]>();
  /** outside the project but still this repo's: a worktree's git dir */
  private readonly localDirs: string[] = [];
  agent = '';

  constructor(
    readonly project: string,
    readonly home: string,
    readonly dry: boolean,
  ) {
    const r = readManifest();
    this.manifest = r.manifest;
    this.manifestError = r.error;
  }

  /** every later operation is on behalf of this agent */
  begin(agent: string): void {
    this.agent = agent;
  }

  scopeOf(file: string): Scope {
    return inside(file, this.project) || this.localDirs.some((d) => inside(file, d)) ? 'local' : 'global';
  }

  /** files under `dir` belong to this project too (a worktree's hooks live in the main checkout's .git) */
  alsoLocal(dir: string): void {
    if (!this.localDirs.includes(dir)) this.localDirs.push(dir);
  }

  entry(file: string): FileEntry | undefined {
    const k = keyOf(file);
    if (this.dels.has(k)) return undefined;
    return this.sets.get(k) ?? this.manifest.files[k];
  }

  /** these bytes at this path are dolly's: what it left there, or what dolly ≤1.0 shipped */
  dollys(file: string, text: string): boolean {
    const e = this.entry(file);
    return (e !== undefined && e.hash === hashText(text)) || shippedBefore(text);
  }

  private push(item: Omit<Item, 'agent' | 'scope'>): void {
    this.items.push({ agent: this.agent, scope: this.scopeOf(item.path), ...item });
  }

  /** a config file under the user's home, not inside the project: created 0600; `mode` for a new file otherwise */
  private put(file: string, text: string, mode?: number): void {
    const homeOnly = inside(file, this.home) && !inside(file, this.project);
    // the directories this write creates are dolly's too: uninstall removes
    // them again once empty, and only them
    const made: string[] = [];
    for (let d = path.dirname(path.resolve(file)); !exists(d); d = path.dirname(d)) {
      if (d === path.dirname(d)) break;
      made.push(d);
    }
    writeText(file, text, { mode: homeOnly ? 0o600 : mode });
    if (made.length) this.made.set(keyOf(file), made);
  }

  /** keep what `file` holds unless it is exactly what dolly last left there */
  private keep(file: string, cur: string | null): void {
    if (cur === null || this.backedUp.has(keyOf(file))) return;
    const e = this.entry(file);
    if (e && e.hash === hashText(cur)) return;
    backupText(file, cur);
    this.backedUp.add(keyOf(file));
  }

  /**
   * The way back to `file` without dolly in it: its bytes now when dolly's
   * part is not in it yet, the recorded way while nothing changed under
   * dolly, otherwise none — uninstall then removes dolly's part surgically.
   */
  private beforeOf(file: string, cur: string | null, hasDolly: boolean): Before | undefined {
    if (cur === null) return { absent: true };
    if (!hasDolly) {
      this.backedUp.add(keyOf(file));
      return { hash: hashText(cur), backup: backupText(file, cur) };
    }
    const e = this.entry(file);
    return e && e.hash === hashText(cur) ? e.before : undefined;
  }

  private note(file: string, kind: FileKind, text: string, extra: { root?: string; before?: Before; parts?: JsonPart[] } = {}): void {
    if (this.dry) return;
    const k = keyOf(file);
    const prev = this.entry(file);
    const scope = this.scopeOf(file);
    const dirs = [...new Set([...(prev?.dirs ?? []), ...(this.made.get(k) ?? [])])];
    this.dels.delete(k);
    this.sets.set(k, {
      kind,
      agents: [...new Set([...(prev?.agents ?? []), this.agent])].sort(),
      scope,
      project: scope === 'local' ? this.project : null,
      ...(extra.root ? { root: extra.root } : {}),
      hash: hashText(text),
      ...(extra.before ? { before: extra.before } : {}),
      ...(extra.parts?.length ? { parts: extra.parts } : {}),
      ...(dirs.length ? { dirs } : {}),
      version: VERSION,
      at: new Date().toISOString(),
    });
  }

  /** dolly no longer has anything at `file` */
  forget(file: string): void {
    if (this.dry) return;
    const k = keyOf(file);
    this.sets.delete(k);
    this.dels.add(k);
  }

  record(r: Omit<InstallRecord, 'version' | 'at'>): void {
    if (this.dry) return;
    this.records.push({ ...r, version: VERSION, at: new Date().toISOString() });
  }

  /* --------------------------------- file -------------------------------- */

  /** a whole file dolly owns, at a path it writes by exact name */
  file(file: string, want: string, opts: { root?: string } = {}): string {
    const cur = readOrNull(file);
    let state: State;
    let owned = false;
    if (cur === null) state = 'missing';
    else if (cur === want) {
      state = 'current';
      owned = true;
    } else {
      owned = this.dollys(file, cur);
      state = owned ? 'stale' : 'edited';
    }
    this.push({ path: file, kind: 'file', state, want, owned, root: opts.root });
    if (state === 'current') {
      this.note(file, 'file', want, { root: opts.root });
      return `up-to-date ${file}`;
    }
    if (!this.dry) {
      if (!owned) this.keep(file, cur);
      this.put(file, want);
      this.note(file, 'file', want, { root: opts.root });
    }
    return `wrote ${file}${state === 'edited' ? ` (it held other text — ${this.dry ? 'it would be kept' : 'kept'} in the install backups)` : ''}`;
  }

  /**
   * A file in a dolly directory that dolly no longer ships: removed when it
   * is provably dolly's, left (and said) when it is anyone else's.
   */
  extra(file: string, opts: { root?: string; stop?: string } = {}): 'removed' | 'left' {
    const cur = readOrNull(file);
    if (cur === null) {
      this.forget(file);
      return 'removed';
    }
    const owned = this.dollys(file, cur);
    this.push({ path: file, kind: 'file', state: 'extra', owned, root: opts.root });
    if (!owned) return 'left';
    if (!this.dry) {
      fs.rmSync(file, { force: true });
      this.forget(file);
      if (opts.stop) removeEmptyDirs(path.dirname(file), opts.stop, false);
    }
    return 'removed';
  }

  /**
   * Mirror a directory dolly owns (skills/dolly): write what changed, remove
   * what it stopped shipping — when that is provably its own.
   */
  tree(from: string, to: string, label: string): string {
    if (!isDir(from)) return `skip (missing in package): ${from}`;
    const want = new Map<string, string>();
    walk(from, (rel, abs) => want.set(rel, fs.readFileSync(abs, 'utf8')));
    let wrote = 0;
    let edited = 0;
    for (const [rel, content] of want) {
      const line = this.file(path.join(to, rel), content, { root: to });
      if (line.startsWith('wrote')) wrote++;
      if (line.includes('install backups')) edited++;
    }
    const removed: string[] = [];
    const left: string[] = [];
    const seen = new Set<string>();
    if (isDir(to)) {
      walk(to, (rel, abs) => {
        seen.add(keyOf(abs));
        if (want.has(rel)) return;
        (this.extra(abs, { root: to, stop: to }) === 'removed' ? removed : left).push(rel);
      });
    }
    // recorded but already gone by hand
    for (const k of Object.keys(this.manifest.files)) {
      const e = this.manifest.files[k];
      if (e.root && keyOf(e.root) === keyOf(to) && !seen.has(k) && !want.has(path.relative(to, k))) this.forget(k);
    }
    if (!wrote && !removed.length && !left.length) return `up-to-date ${to}`;
    const parts = [
      wrote && `${wrote} file(s) written${edited ? `, ${edited} of them edited by hand before (kept in the install backups)` : ''}`,
      removed.length && `removed ${removed.join(', ')}`,
      left.length && `left ${left.join(', ')} (not dolly's, or edited since — not removed)`,
    ];
    return `synced ${label} → ${to} (${parts.filter(Boolean).join('; ')})`;
  }

  /**
   * Shipped commands as `dolly-<name>.md` beside the user's own: written by
   * exact name; one dolly stopped shipping is removed only when provably its own.
   */
  commands(dir: string, shipped: Map<string, string>): string[] {
    const out: string[] = [];
    const names = new Set<string>();
    for (const [name, content] of shipped) {
      names.add(name);
      out.push(this.file(path.join(dir, name), content));
    }
    const candidates = new Set<string>();
    for (const [k, e] of Object.entries(this.manifest.files)) {
      if (e.kind === 'file' && !e.root && path.dirname(k) === keyOf(dir)) candidates.add(path.basename(k));
    }
    try {
      for (const f of fs.readdirSync(dir)) if (/^dolly-.*\.md$/.test(f)) candidates.add(f);
    } catch {
      /* no directory yet */
    }
    for (const f of [...candidates].sort()) {
      if (names.has(f)) continue;
      const file = path.join(dir, f);
      if (!exists(file)) {
        this.forget(file);
        continue;
      }
      out.push(
        this.extra(file) === 'removed'
          ? `removed ${file} (no longer shipped)`
          : `left ${file} — not written by dolly (or edited since); not removed`,
      );
    }
    return out;
  }

  /* --------------------------------- block ------------------------------- */

  /** the instruction block in a file the user owns */
  block(file: string, body: string): string {
    const cur = readOrNull(file);
    const src = cur ?? '';
    let next: string;
    try {
      next = setBlock(src, 'instructions', body);
    } catch (err) {
      this.push({ path: file, kind: 'block', state: 'refused', want: body, why: (err as Error).message });
      // a start marker with no end: skip this file, keep installing the rest
      return `skipped ${file} — ${(err as Error).message}`;
    }
    const old = getBlock(src, 'instructions');
    const want = readStamp(body);
    let state: State = 'missing';
    let from: string | null = null;
    if (old !== null) {
      const o = readStamp(old);
      from = o.version;
      if (o.text === want.text) state = 'current';
      else if (o.version && cmpSemver(o.version, VERSION) > 0) state = 'newer';
      else if ((o.version && cmpSemver(o.version, VERSION) < 0) || (!o.version && knownOldBlock(o.text))) state = 'stale';
      else state = 'edited';
    }
    this.push({ path: file, kind: 'block', state, want: body, from, why: old !== null ? removedWording(old) : undefined });
    if (state === 'current') {
      const e = this.entry(file);
      this.note(file, 'block', src, { before: e && e.hash === hashText(src) ? e.before : undefined });
      return `up-to-date ${file}`;
    }
    if (state === 'newer') {
      return `skipped ${file} — its dolly block was written by dolly ${from}, newer than this one (${VERSION}); left as is — upgrade dolly`;
    }
    if (!this.dry) {
      const before = this.beforeOf(file, cur, old !== null);
      this.keep(file, cur);
      this.put(file, next);
      this.note(file, 'block', next, { before });
    }
    return `wrote ${file}`;
  }

  /* ---------------------------------- json ------------------------------- */

  /**
   * Change a JSON config the user owns. `mutate` returns whether it changed
   * anything; `keys` and `hooks` name what of it is dolly's, for uninstall.
   * A file that does not parse is skipped with instructions, never replaced.
   */
  json(
    file: string,
    what: string,
    mutate: (cfg: Record<string, any>) => boolean,
    opts: { keys?: KeySpec[]; hooks?: HookSpec[]; fallback?: Record<string, any>; record?: boolean } = {},
  ): string {
    const keys = opts.keys ?? [];
    const hooks = opts.hooks ?? [];
    const raw = readOrNull(file);
    let cfg: Record<string, any>;
    try {
      cfg = readJsonForUpdate<Record<string, any>>(file, JSON.parse(JSON.stringify(opts.fallback ?? {})));
    } catch (err) {
      if (!(err instanceof JsonFileError)) throw err;
      this.push({ path: file, kind: 'json', state: 'refused', keys, hooks, why: err.message });
      return `skipped ${file} — ${err.message}. Add ${what} by hand.`;
    }
    const before = JSON.parse(JSON.stringify(cfg));
    const changed = mutate(cfg);
    const present =
      keys.some((k) => valueAt(before, k.path) !== undefined) || hooks.some((h) => hookCommands(before, h.event).includes(h.command));
    const state: State = !changed ? 'current' : present ? 'stale' : 'missing';
    if (opts.record !== false) this.push({ path: file, kind: 'json', state, keys, hooks });
    const parts = (): JsonPart[] => {
      const had = this.entry(file)?.parts ?? [];
      const out: JsonPart[] = [...had];
      for (const k of keys) {
        if (had.some((p) => 'key' in p && jsonEqual(p.key, k.path))) continue;
        const v = valueAt(before, k.path);
        out.push(v === undefined || jsonEqual(v, k.fresh) ? { key: k.path } : { key: k.path, prev: v });
      }
      for (const h of hooks) {
        if (!had.some((p) => 'hook' in p && p.hook === h.event && p.command === h.command)) out.push({ hook: h.event, command: h.command });
      }
      return out;
    };
    if (!changed) {
      if (opts.record !== false && present && raw !== null) {
        const e = this.entry(file);
        this.note(file, 'json', raw, { before: e && e.hash === hashText(raw) ? e.before : undefined, parts: parts() });
      }
      return `up-to-date ${file} (${what})`;
    }
    if (!this.dry) {
      const text = raw !== null && raw.trim() ? patchJsonText(raw, cfg) : `${JSON.stringify(cfg, null, 2)}\n`;
      const b = opts.record === false ? undefined : this.beforeOf(file, raw, present);
      this.keep(file, raw);
      this.put(file, text);
      if (opts.record !== false) this.note(file, 'json', text, { before: b, parts: parts() });
      else {
        // an edit dolly does not own (the pre-rename cleanup): what it owns
        // in the file is unchanged, only the bytes it last saw are new
        const e = this.entry(file);
        if (e) this.note(file, e.kind, text, { before: e.before, parts: e.parts, root: e.root });
      }
    }
    return `wrote ${file} (${what})`;
  }

  /* ---------------------------------- toml ------------------------------- */

  /** dolly's MCP table in Codex's config.toml, between its markers */
  toml(file: string, block: string): string {
    const cur = readOrNull(file);
    const src = cur ?? '';
    const r = setTomlBlock(src, block);
    if ('refuse' in r) {
      this.push({ path: file, kind: 'toml', state: 'refused', want: block, why: r.refuse });
      return `skipped ${file} — ${r.refuse}`;
    }
    const had = tomlState(src).kind === 'block';
    const state: State = r.text === src ? 'current' : had ? 'stale' : 'missing';
    this.push({ path: file, kind: 'toml', state, want: block });
    if (state === 'current') {
      const e = this.entry(file);
      this.note(file, 'toml', src, { before: e && e.hash === hashText(src) ? e.before : undefined });
      return `up-to-date ${file}`;
    }
    if (!this.dry) {
      const before = this.beforeOf(file, cur, had);
      this.keep(file, cur);
      this.put(file, r.text);
      this.note(file, 'toml', r.text, { before });
    }
    return `wrote ${file}`;
  }

  /* --------------------------------- script ------------------------------ */

  /**
   * dolly's marker block in a shell script someone else may own — a git hook.
   * A script that is not there yet is created executable with a `#!/bin/sh`
   * line; one that is keeps its bytes, mode and owner around dolly's lines.
   */
  script(file: string, block: string): string {
    const cur = readOrNull(file);
    const src = cur ?? '#!/bin/sh\n';
    const r = setShellBlock(src, block);
    if ('refuse' in r) {
      this.push({ path: file, kind: 'script', state: 'refused', want: block, why: r.refuse });
      return `skipped ${file} — ${r.refuse}`;
    }
    const had = shellState(src).kind === 'block';
    const state: State = cur !== null && r.text === cur ? 'current' : had ? 'stale' : 'missing';
    this.push({ path: file, kind: 'script', state, want: block });
    if (state === 'current') {
      const e = this.entry(file);
      this.note(file, 'script', src, { before: e && e.hash === hashText(src) ? e.before : undefined });
      return `up-to-date ${file}`;
    }
    if (!this.dry) {
      const before = this.beforeOf(file, cur, had);
      this.keep(file, cur);
      this.put(file, r.text, cur === null ? 0o755 : undefined);
      this.note(file, 'script', r.text, { before });
    }
    return `wrote ${file}`;
  }

  /* --------------------------------- legacy ------------------------------ */

  /** a text rewrite of a file dolly does not record (the pre-rename markers) */
  rewrite(file: string, next: string): void {
    if (this.dry) return;
    const cur = readOrNull(file);
    this.keep(file, cur);
    this.put(file, next);
    const e = this.entry(file);
    if (e) this.note(file, e.kind, next, { before: e.before, parts: e.parts, root: e.root });
  }

  /** a pre-rename `dollie` directory: moved into the backups, never deleted */
  retire(dir: string): string {
    if (this.dry) return `would move ${dir} into the install backups (pre-rename files)`;
    const dest = backupMove(dir);
    return `moved ${dir} → ${dest} (pre-rename files)`;
  }

  /* --------------------------------- commit ------------------------------ */

  /** write what this run did into the manifest; the reason when it could not */
  commit(): string | null {
    if (this.dry || (!this.sets.size && !this.dels.size && !this.records.length)) return null;
    if (this.manifestError) return this.manifestError;
    return updateManifest((m) => {
      for (const k of this.dels) delete m.files[k];
      for (const [k, v] of this.sets) m.files[k] = v;
      for (const r of this.records) {
        m.installs = m.installs.filter((x) => !(x.agent === r.agent && x.scope === r.scope && x.project === r.project));
        m.installs.push(r);
      }
    });
  }
}

/** every file under `dir`, relative path first */
export function walk(dir: string, fn: (rel: string, abs: string) => void, rel = ''): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) walk(dir, fn, r);
    else if (e.isFile()) fn(r, path.join(dir, r));
  }
}

/** remove `dir` and its parents while empty, up to `stop` (removed too when `inclusive`) */
export function removeEmptyDirs(dir: string, stop: string, inclusive: boolean): void {
  let d = path.resolve(dir);
  const end = path.resolve(stop);
  if (!inside(d, end)) return;
  for (;;) {
    if (d === end && !inclusive) return;
    try {
      if (fs.readdirSync(d).length) return;
      fs.rmdirSync(d);
    } catch {
      return;
    }
    if (d === end) return;
    d = path.dirname(d);
  }
}
