/**
 * `dolly uninstall`: take back what `dolly install` put outside the store.
 *
 * Planned before anything is touched, from two sources that must agree on
 * what is dolly's: the install manifest (what dolly recorded writing, and
 * what each shared file was before) and a survey of every path an install
 * can write (install.ts `survey`), which finds what an install made before
 * the manifest existed. What is removed:
 *  - a file dolly owns whole, only when its bytes are provably dolly's;
 *  - dolly's block, JSON keys and hook entries, TOML block and git-hook lines, out of files
 *    the user owns — the file restored to its exact bytes from before dolly
 *    when nothing else changed in it since, removed when dolly created it
 *    and nothing else is left in it, edited surgically otherwise;
 *  - nothing another still-installed agent reads (AGENTS.md is shared by
 *    five targets).
 * The store — task memory — is never part of it; see `--purge-store`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { JsonFileError, exists, hashText, readJsonForUpdate, writeText } from './core/fsx.js';
import { jsonEqual, patchJsonText } from './core/jsonedit.js';
import { backupText, keyOf, readManifest, updateManifest, type FileEntry, type FileKind, type JsonPart, type Scope } from './core/manifest.js';
import { getBlock, removeBlock, setBlock } from './core/md.js';
import { shippedBefore } from './core/shipped.js';
import { removeShellBlock, removeTomlBlock, shellState, tomlState } from './core/tomledit.js';
import { hookCommands, removeEmptyDirs, valueAt, type HookSpec, type Item, type KeySpec } from './footprint.js';
import { TARGETS, survey } from './install.js';

export type Action =
  /** the file goes: dolly's whole, or nothing but dolly's left in it */
  | 'remove'
  /** the file goes back to exactly what it was before dolly */
  | 'restore'
  /** dolly's part comes out, the rest stays */
  | 'edit'
  /** still read by an agent that stays installed */
  | 'keep'
  /** not provably dolly's, or not safe to edit: left, with the reason */
  | 'leave';

export interface Step {
  path: string;
  kind: FileKind;
  scope: Scope;
  agents: string[];
  action: Action;
  why: string;
}

interface Planned extends Step {
  run(): void;
}

export interface UninstallPlan {
  steps: Planned[];
  /** manifest entries that point at nothing any more */
  stale: string[];
  manifestError: string | null;
}

function readOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** keep what is there unless it is exactly what dolly last left there */
function keep(file: string, cur: string, e: FileEntry | undefined): void {
  if (!e || e.hash !== hashText(cur)) backupText(file, cur);
}

/** the bytes the file had before dolly, if they can still be had exactly */
function restorable(cur: string, e: FileEntry | undefined): { absent: true } | { text: string } | null {
  if (!e?.before || e.hash !== hashText(cur)) return null;
  if ('absent' in e.before) return { absent: true };
  const text = readOrNull(e.before.backup);
  return text !== null && hashText(text) === e.before.hash ? { text } : null;
}

/** nothing but empty containers (and opencode's `$schema`, when dolly wrote it) */
function emptyJson(v: unknown, dropSchema: boolean): boolean {
  if (Array.isArray(v)) return v.every((x) => emptyJson(x, false));
  if (v && typeof v === 'object') {
    return Object.entries(v).every(([k, x]) => (dropSchema && k === '$schema') || emptyJson(x, false));
  }
  return false;
}

function deleteAt(obj: Record<string, any>, keys: string[]): void {
  let cur: any = obj;
  for (const k of keys.slice(0, -1)) {
    if (!cur || typeof cur !== 'object') return;
    cur = cur[k];
  }
  if (cur && typeof cur === 'object') delete cur[keys[keys.length - 1]];
}

function setAt(obj: Record<string, any>, keys: string[], v: unknown): void {
  let cur: any = obj;
  for (const k of keys.slice(0, -1)) {
    if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k];
  }
  cur[keys[keys.length - 1]] = v;
}

/** drop dolly's hook entries; a group, event or `hooks` left empty by that goes too */
function dropHooks(cfg: Record<string, any>, hooks: { hook: string; command: string }[]): void {
  for (const h of hooks) {
    const groups = valueAt(cfg, ['hooks', h.hook]);
    if (!Array.isArray(groups)) continue;
    const kept = [];
    for (const g of groups) {
      const list: any[] = Array.isArray(g?.hooks) ? g.hooks : [];
      const left = list.filter((x) => x?.command !== h.command);
      if (left.length === list.length) kept.push(g);
      else if (left.length) kept.push({ ...g, hooks: left });
    }
    if (kept.length) cfg.hooks[h.hook] = kept;
    else delete cfg.hooks[h.hook];
  }
  if (cfg.hooks && typeof cfg.hooks === 'object' && !Array.isArray(cfg.hooks) && !Object.keys(cfg.hooks).length) delete cfg.hooks;
}

/** the parts of a JSON config that are dolly's: recorded, or matching exactly what dolly writes */
function jsonParts(cfg: unknown, e: FileEntry | undefined, keys: KeySpec[], hooks: HookSpec[]): { parts: JsonPart[]; foreign: string[] } {
  const parts: JsonPart[] = [...(e?.parts ?? [])];
  const foreign: string[] = [];
  const hasKey = (p: string[]) => parts.some((x) => 'key' in x && jsonEqual(x.key, p));
  for (const k of keys) {
    const v = valueAt(cfg, k.path);
    if (v === undefined || hasKey(k.path)) continue;
    if (jsonEqual(v, k.fresh)) parts.push({ key: k.path });
    else foreign.push(k.path.join('.'));
  }
  for (const h of hooks) {
    const sub = /dolly hook (\S+)/.exec(h.command)?.[1];
    for (const c of hookCommands(cfg, h.event)) {
      if ((c === h.command || c === `dolly hook ${sub}`) && !parts.some((x) => 'hook' in x && x.hook === h.event && x.command === c)) {
        parts.push({ hook: h.event, command: c });
      }
    }
  }
  return { parts: parts.filter((p) => ('key' in p ? valueAt(cfg, p.key) !== undefined : hookCommands(cfg, p.hook).includes(p.command))), foreign };
}

function planFile(file: string, cur: string, e: FileEntry | undefined, items: Item[], base: Omit<Step, 'action' | 'why'>): Planned {
  const wants = items.map((i) => i.want).filter((w): w is string => typeof w === 'string');
  const owned = (e !== undefined && e.hash === hashText(cur)) || shippedBefore(cur) || wants.includes(cur);
  const root = e?.root ?? items.find((i) => i.root)?.root;
  if (!owned) {
    return { ...base, action: 'leave', why: 'not written by dolly, or edited since — delete it yourself if it is not yours', run() {} };
  }
  return {
    ...base,
    action: 'remove',
    why: 'dolly’s file',
    run() {
      fs.rmSync(file, { force: true });
      if (root) removeEmptyDirs(path.dirname(file), root, true);
    },
  };
}

function planBlock(file: string, cur: string, e: FileEntry | undefined, base: Omit<Step, 'action' | 'why'>): Planned | null {
  try {
    setBlock(cur, 'instructions', '');
  } catch (err) {
    return { ...base, action: 'leave', why: (err as Error).message, run() {} };
  }
  if (getBlock(cur, 'instructions') === null) return null;
  const back = restorable(cur, e);
  if (back) {
    return {
      ...base,
      action: 'absent' in back ? 'remove' : 'restore',
      why: 'absent' in back ? 'dolly created it and nothing else changed in it' : 'back to its exact bytes from before dolly',
      run() {
        if ('absent' in back) fs.rmSync(file, { force: true });
        else writeText(file, back.text);
      },
    };
  }
  const next = removeBlock(cur, 'instructions').replace(/\n{2,}$/, '\n');
  if (!next.trim()) {
    return { ...base, action: 'remove', why: 'nothing but dolly’s block in it', run: () => (keep(file, cur, e), fs.rmSync(file, { force: true })) };
  }
  return { ...base, action: 'edit', why: 'dolly’s instruction block removed', run: () => (keep(file, cur, e), writeText(file, next)) };
}

function planJson(file: string, cur: string, e: FileEntry | undefined, items: Item[], base: Omit<Step, 'action' | 'why'>): Planned | null {
  let cfg: Record<string, any>;
  try {
    cfg = readJsonForUpdate<Record<string, any>>(file, {});
  } catch (err) {
    if (!(err instanceof JsonFileError)) throw err;
    return { ...base, action: 'leave', why: `${err.message} — remove dolly's entries by hand`, run() {} };
  }
  const keys = items.flatMap((i) => i.keys ?? []);
  const hooks = items.flatMap((i) => i.hooks ?? []);
  const { parts, foreign } = jsonParts(cfg, e, keys, hooks);
  if (!parts.length) {
    return foreign.length ? { ...base, action: 'leave', why: `${foreign.join(', ')} holds settings that are not dolly's own — left`, run() {} } : null;
  }
  const back = restorable(cur, e);
  if (back) {
    return {
      ...base,
      action: 'absent' in back ? 'remove' : 'restore',
      why: 'absent' in back ? 'dolly created it and nothing else changed in it' : 'back to its exact bytes from before dolly',
      run() {
        if ('absent' in back) fs.rmSync(file, { force: true });
        else writeText(file, back.text);
      },
    };
  }
  const next: Record<string, any> = JSON.parse(JSON.stringify(cfg));
  for (const p of parts) {
    if ('key' in p) {
      if (p.prev !== undefined) setAt(next, p.key, p.prev);
      else deleteAt(next, p.key);
    }
  }
  dropHooks(next, parts.filter((p): p is { hook: string; command: string } => 'hook' in p));
  const what = parts.map((p) => ('key' in p ? `${p.key.join('.')}${p.prev !== undefined ? ' (put back as it was)' : ''}` : `${p.hook} hook`)).join(', ');
  if (e?.before && 'absent' in e.before && emptyJson(next, true)) {
    return { ...base, action: 'remove', why: `dolly created it; nothing but ${what} in it`, run: () => (keep(file, cur, e), fs.rmSync(file, { force: true })) };
  }
  const text = patchJsonText(cur, next);
  return { ...base, action: 'edit', why: `removed ${what}`, run: () => (keep(file, cur, e), writeText(file, text)) };
}

function planToml(file: string, cur: string, e: FileEntry | undefined, base: Omit<Step, 'action' | 'why'>): Planned | null {
  const st = tomlState(cur);
  if (st.kind === 'none') return null;
  if (st.kind === 'refuse') return { ...base, action: 'leave', why: st.why, run() {} };
  const back = restorable(cur, e);
  if (back) {
    return {
      ...base,
      action: 'absent' in back ? 'remove' : 'restore',
      why: 'absent' in back ? 'dolly created it and nothing else changed in it' : 'back to its exact bytes from before dolly',
      run() {
        if ('absent' in back) fs.rmSync(file, { force: true });
        else writeText(file, back.text);
      },
    };
  }
  const r = removeTomlBlock(cur);
  if ('refuse' in r) return { ...base, action: 'leave', why: r.refuse, run() {} };
  if (!r.text.trim() && e?.before && 'absent' in e.before) {
    return { ...base, action: 'remove', why: 'dolly created it; nothing but its block in it', run: () => (keep(file, cur, e), fs.rmSync(file, { force: true })) };
  }
  return { ...base, action: 'edit', why: 'dolly’s [mcp_servers.dolly] block removed', run: () => (keep(file, cur, e), writeText(file, r.text)) };
}

function planScript(file: string, cur: string, e: FileEntry | undefined, base: Omit<Step, 'action' | 'why'>): Planned | null {
  const st = shellState(cur);
  if (st.kind === 'none') return null;
  if (st.kind === 'refuse') return { ...base, action: 'leave', why: st.why, run() {} };
  const back = restorable(cur, e);
  if (back) {
    return {
      ...base,
      action: 'absent' in back ? 'remove' : 'restore',
      why: 'absent' in back ? 'dolly created it and nothing else changed in it' : 'back to its exact bytes from before dolly',
      run() {
        if ('absent' in back) fs.rmSync(file, { force: true });
        else writeText(file, back.text);
      },
    };
  }
  const r = removeShellBlock(cur);
  if ('refuse' in r) return { ...base, action: 'leave', why: r.refuse, run() {} };
  // dolly made it and only its shebang is left: the hook goes, as if never installed
  if (/^(#![^\n]*\n?)?\s*$/.test(r.text) && e?.before && 'absent' in e.before) {
    return { ...base, action: 'remove', why: 'dolly created it; nothing but its lines in it', run: () => (keep(file, cur, e), fs.rmSync(file, { force: true })) };
  }
  return { ...base, action: 'edit', why: 'dolly’s Dolly-Task lines removed', run: () => (keep(file, cur, e), writeText(file, r.text)) };
}

/**
 * What uninstalling `agents` (all when empty) from `scopes` would do, path
 * by path. Reads only.
 */
export function planUninstall(project: string, agents: string[], scopes: Scope[]): UninstallPlan {
  const selected = new Set(agents.length ? agents : TARGETS.map((t) => t.id));
  const { manifest, error } = readManifest();
  const items = [...survey(project, [], false), ...survey(project, [], true)].filter((i) => scopes.includes(i.scope));
  const byPath = new Map<string, Item[]>();
  for (const i of items) byPath.set(keyOf(i.path), [...(byPath.get(keyOf(i.path)) ?? []), i]);
  for (const [k, e] of Object.entries(manifest.files)) {
    if (!scopes.includes(e.scope) || (e.scope === 'local' && e.project !== project)) continue;
    if (!byPath.has(k)) byPath.set(k, []);
  }
  const steps: Planned[] = [];
  const stale: string[] = [];
  for (const [file, its] of [...byPath].sort(([a], [b]) => a.localeCompare(b))) {
    const e = manifest.files[file];
    const cur = readOrNull(file);
    if (cur === null) {
      if (e) stale.push(file);
      continue;
    }
    const kind: FileKind = e?.kind ?? its[0]?.kind ?? 'file';
    const owners = e ? e.agents : [...new Set(its.map((i) => i.agent))].sort();
    const scope: Scope = e?.scope ?? its[0].scope;
    const base = { path: file, kind, scope, agents: owners };
    // nothing to do with the agents being uninstalled
    if (!owners.some((a) => selected.has(a))) continue;
    const remaining = owners.filter((a) => !selected.has(a));
    let step: Planned | null = null;
    if (kind === 'file') {
      const live = its.filter((i) => i.state !== 'missing');
      if (!e && !live.length) continue;
      step = planFile(file, cur, e, its, base);
    } else if (kind === 'block') step = planBlock(file, cur, e, base);
    else if (kind === 'json') step = planJson(file, cur, e, its, base);
    else if (kind === 'script') step = planScript(file, cur, e, base);
    else step = planToml(file, cur, e, base);
    // a recorded file is kept for the agents still recorded on it; an
    // unrecorded shared file for every agent that would write it
    if (step && remaining.length && step.action !== 'leave') {
      step = { ...base, action: 'keep', why: `also ${remaining.join(', ')}'s — \`dolly uninstall ${remaining.join(' ')}\` too to remove it`, run() {} };
    }
    if (step) steps.push(step);
    else if (e) stale.push(file);
  }
  return { steps, stale, manifestError: error };
}

/**
 * Carry out a plan, then update the manifest: entries removed with their
 * files, agents dropped from files they share, install records forgotten.
 * Returns the manifest problem, if it could not be updated.
 */
export function applyUninstall(plan: UninstallPlan, project: string, agents: string[], scopes: Scope[]): string | null {
  const selected = new Set(agents.length ? agents : TARGETS.map((t) => t.id));
  const done = new Set<string>();
  for (const s of plan.steps) {
    if (s.action === 'keep' || s.action === 'leave') continue;
    s.run();
    done.add(keyOf(s.path));
  }
  // directories dolly created for what it just removed, deepest first, if empty now
  const { manifest } = readManifest();
  const dirs = [...done].flatMap((k) => (exists(k) ? [] : (manifest.files[k]?.dirs ?? [])));
  for (const d of [...new Set(dirs)].sort((a, b) => b.length - a.length)) {
    try {
      fs.rmdirSync(d);
    } catch {
      /* not empty, or gone: either way not dolly's to take */
    }
  }
  if (plan.manifestError) return plan.manifestError;
  return updateManifest((m) => {
    for (const k of [...done, ...plan.stale]) delete m.files[k];
    for (const s of plan.steps) {
      const e = m.files[keyOf(s.path)];
      if (s.action === 'keep' && e) e.agents = e.agents.filter((a) => !selected.has(a));
    }
    m.installs = m.installs.filter((r) => !(selected.has(r.agent) && scopes.includes(r.scope) && (r.scope === 'global' || r.project === project)));
  });
}

