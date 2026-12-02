import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fold, foldWindow, hasEventLog, readEventsReport } from './log.js';
import { hasStepLog, stepRefs } from './steplog.js';
import { metaProblem, statusProblem } from './validate.js';
import { DEFAULT_CONFIG, STORE_VERSION, type Config, type Task, type TaskMeta } from './types.js';
import {
  ensureDir,
  exists,
  isDir,
  listDirs,
  noteWrite,
  readJson,
  readJsonForUpdate,
  readTextOr,
  writeJson,
  writeText,
} from './fsx.js';
import { fuzzyBest, FUZZY_MIN_SCORE } from './fuzzy.js';
import { parseFrontmatter } from './md.js';
import { commonDir, ensureRepo, repoRoot } from './git.js';
import { dollyHome } from './home.js';
import { handlesOf, resolveIdentity, type Identity } from './identity.js';
import { runMemo } from './run.js';
import { currentSessionId } from './session.js';
import { scanTasks } from './taskcache.js';

export const STORE_DIRNAME = '.dolly';
/**
 * Per-person settings, gitignored. Identity lives here and never in the shared
 * config: a committed `user` stamps every teammate's steps with one handle,
 * which quietly destroys the attribution the store exists to provide.
 */
export const LOCAL_CONFIG = 'local.json';
/** pre-rename directory name; still discovered so `dolly migrate` can move it */
export const LEGACY_STORE_DIRNAME = '.dollie';
export const TASKS = 'tasks';

/**
 * Alphabet for generated task ids: base32 minus vowels and the digits/letters
 * that read as each other. 28^8 ≈ 3.8×10^11 values, none of which spell
 * anything or get mistyped as another.
 */
export const ID_ALPHABET = '23456789bcdfghjkmnpqrstvwxyz';
const ID_LENGTH = 8;

/** random id drawn from ID_ALPHABET; uniqueness against existing tasks is the caller's job */
export function newHashId(): string {
  let out = '';
  while (out.length < ID_LENGTH) {
    const b = crypto.randomBytes(1)[0];
    // 256 % 28 != 0: plain `b % 28` favours the first four letters by ~11% vs
    // ~10% — invisible at this scale, but rejection sampling is one line
    if (b >= 256 - (256 % ID_ALPHABET.length)) continue;
    out += ID_ALPHABET[b % ID_ALPHABET.length];
  }
  return out;
}

/** thrown when a ref matches several tasks; carries them ranked best-first */
export class AmbiguousRef extends Error {
  candidates: Task[];
  constructor(ref: string, candidates: Task[]) {
    super(
      `ambiguous task ref "${ref}" — matches: ${candidates
        .slice(0, 5)
        .map((t) => `${t.meta.id} ${t.meta.slug}`)
        .join(', ')}${candidates.length > 5 ? `, +${candidates.length - 5} more` : ''}`,
    );
    this.name = 'AmbiguousRef';
    this.candidates = candidates;
  }
}

/**
 * How a ref named its task. Everything up to `word` is something the caller
 * actually typed; `closest` is the ranker's guess (a substring inside a word,
 * a prefix that beat a rival, a subsequence of letters).
 */
export type RefMatch = 'current' | 'id' | 'slug' | 'title' | 'word' | 'closest';

/**
 * A write lands on whatever the ref resolves to, so a write accepts only what
 * names a task; a read may guess, and says so.
 */
export type RefMode = 'read' | 'write';

/** a write whose ref only resembles tasks: carries them ranked, best first */
export class LooseRef extends Error {
  candidates: Task[];
  constructor(ref: string, candidates: Task[]) {
    const shown = candidates.slice(0, 5).map((t) => `${t.meta.id} "${t.meta.title}"`);
    super(
      `"${ref}" does not name a task — a write needs its id, slug, exact title, or a whole word only its title has. ` +
        `Closest: ${shown.join(', ')}${candidates.length > 5 ? `, +${candidates.length - 5} more` : ''}. ` +
        `Re-run with the id${candidates.length === 1 ? ` (${candidates[0].meta.id})` : ''}.`,
    );
    this.name = 'LooseRef';
    this.candidates = candidates;
  }
}

/** lowercase words of a title, slug or ref: `Fix OAuth-login (v2)` → fix oauth login v2 */
function words(s: string): string[] {
  return s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** does `needle` occur in `hay` as a run of whole words? */
function hasWordRun(hay: string[], needle: string[]): boolean {
  if (!needle.length || needle.length > hay.length) return false;
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let k = 0; k < needle.length; k++) if (hay[i + k] !== needle[k]) continue outer;
    return true;
  }
  return false;
}

/** shortest hash prefix that names a task on a write — `abc` is a word, `b4tk` is a handle */
const ID_PREFIX_MIN = 4;

/**
 * The refs that name a task rather than resemble one: exact id, slug or title,
 * else a hash prefix or a run of whole words of the title or slug. `tied` when
 * that kind of name fits several tasks.
 */
function exactRef(ref: string, tasks: Task[]): { task: Task; match: RefMatch } | { tied: Task[]; kind: 'name' | 'word' } | null {
  const padded = /^\d+$/.test(ref) ? ref.padStart(4, '0') : null;
  const lower = ref.toLowerCase();
  const title = lower.replace(/\s+/g, ' ');
  const tiers: [RefMatch, (t: Task) => boolean][] = [
    ['id', (t) => t.meta.id === ref || (padded !== null && t.meta.id === padded)],
    ['slug', (t) => t.meta.slug.toLowerCase() === lower],
    ['title', (t) => t.meta.title.toLowerCase().replace(/\s+/g, ' ') === title],
  ];
  for (const [match, hit] of tiers) {
    const found = tasks.filter(hit);
    if (found.length === 1) return { task: found[0], match };
    if (found.length > 1) return { tied: found, kind: 'name' };
  }
  const needle = words(ref);
  const idPrefix = ref.length >= ID_PREFIX_MIN && /^[0-9a-z]+$/.test(ref);
  const found = tasks.filter(
    (t) =>
      (idPrefix && t.meta.id.startsWith(ref)) ||
      // one letter is in every other title: a word must be a real one
      (needle.join('').length >= 2 && (hasWordRun(words(t.meta.title), needle) || hasWordRun(words(t.meta.slug), needle))),
  );
  if (found.length === 1) return { task: found[0], match: 'word' };
  if (found.length > 1) return { tied: found, kind: 'word' };
  return null;
}

/**
 * The store explains itself to whoever opens it — including the fact that an
 * out-of-repo store is nobody else's to read, which is the opposite of the
 * advice the in-repo one gives.
 */
function storeReadme(inRepo: boolean, project: string): string {
  const opening = inRepo
    ? `Commit this directory: it is how the next session — yours or a teammate's —
knows what was decided and why.`
    : `This store sits outside the project it describes (${project}), because that
is what was chosen at setup. It is private to you: there is nothing to commit,
and a teammate cloning that repo gets their own. \`dolly init\` moves it back
into the repo if you want it shared.`;
  return STORE_README.replace('%OPENING%', opening);
}

const STORE_README = `# .dolly — shared task memory

Written and read by coding agents via the \`dolly\` CLI (\`npm i -g @dlrm/dolly\`).
%OPENING%

- \`tasks/<id>-slug/task.md\` — short spec, success criteria, and a one-line-per-event
  log. Start here. Every line is stamped with the GitHub handle of whoever did it.
  Generated from \`log.jsonl\` beside it (the append-only record), and rebuilt
  by dolly whenever the two disagree — after a merge, say.
- \`tasks/<id>-slug/context/spec.md\` — current full spec at the top, every
  superseded version below it under "Superseded versions".
- \`tasks/<id>-slug/context/steps.md\` — full context of each step: decisions,
  rejected options, gotchas, what to do next. Generated from \`steps.jsonl\`
  beside it (one line per step, append-only), like task.md from its log.
  \`steps.compacted.md\` holds the bodies a rollup moved out of view.
- \`tasks/<id>-slug/context/plan.md\` — the planning interview, when there was one.

The \`.jsonl\` files are the record and merge as a union (\`.gitattributes\`);
the markdown beside them is what people read, re-rendered after a merge. If a
merge brings in text a record does not hold, dolly imports it or reports it —
it never renders over it.

Read with \`dolly board\`, \`dolly context <ref>\`.
Do not hand-edit these files — the CLI maintains frontmatter, spec versions and
step counters.
`;

export interface StoreLocation {
  root: string;
  /** where the store lives relative to the user's project */
  kind: 'env' | 'found' | 'linked' | 'repo' | 'global';
  /** project root the store describes */
  project: string;
  /** true when this is a pre-rename `.dollie/` store awaiting `dolly migrate` */
  legacy?: boolean;
}

export { dollyHome } from './home.js';

/**
 * Collapse a path under the user's real home to a leading `~`, so values
 * stored in index.json survive a move to a machine with a different home.
 * A path outside home (a custom store dir) is returned unchanged. Anchored on
 * a path boundary so /home/bobby never matches home /home/bob.
 */
/**
 * The user's home, symlinks resolved. os.homedir() returns $HOME as the shell
 * set it, which on macOS is the unresolved /var or /tmp symlink, while every
 * path we compare against is realpath'd — so without this the prefix never
 * matches and nothing tilde-encodes.
 */
function realHome(): string {
  const home = os.homedir();
  try {
    return fs.realpathSync(home);
  } catch {
    return home;
  }
}

export function tildeEncode(abs: string): string {
  const home = realHome();
  if (abs === home) return '~';
  const prefix = home.endsWith(path.sep) ? home : home + path.sep;
  return abs.startsWith(prefix) ? '~/' + abs.slice(prefix.length) : abs;
}

/** Inverse of tildeEncode: `~`/`~/...` expand against the current home; else unchanged. */
export function tildeExpand(rel: string): string {
  if (rel === '~') return realHome();
  if (rel.startsWith('~/')) return path.join(realHome(), rel.slice(2));
  return rel;
}

/** `~/.dolly/projects` — every store that deliberately lives outside its repo */
export function projectsDir(home = dollyHome()): string {
  return path.join(home, STORE_DIRNAME, 'projects');
}

export function indexFile(home = dollyHome()): string {
  return path.join(projectsDir(home), 'index.json');
}

/**
 * The identity a repo keys its GLOBAL store on: the working-tree root, derived
 * from the shared git dir so it is identical across every worktree. A repo and
 * all its `git worktree add` checkouts therefore resolve to one store. null
 * outside a git repo, where the caller falls back to the resolved path.
 */
export function repoIdentity(cwd: string): string | null {
  const common = commonDir(cwd);
  if (!common) return null;
  return path.basename(common) === '.git' ? path.dirname(common) : common;
}

/**
 * Index key for a repo's LOCAL store: the resolved path, tilde-encoded so a
 * synced index resolves under a different home.
 */
export function localKey(p: string): string {
  return tildeEncode(projectKey(p));
}

/**
 * Index key for a repo's GLOBAL store: its shared identity (so worktrees agree),
 * tilde-encoded so a synced index resolves under a different home. Falls back to
 * the resolved path outside a git repo.
 */
export function globalKey(cwd: string): string {
  return tildeEncode(repoIdentity(cwd) ?? projectKey(cwd));
}

export function globalStoreFor(project: string, home = dollyHome()): string {
  // Canonicalise so all worktrees of a repo name the same folder.
  const id = globalKey(project);
  const hash = crypto.createHash('sha1').update(id).digest('hex').slice(0, 8);
  return path.join(projectsDir(home), `${path.basename(id)}-${hash}`);
  // (id is tilde-encoded, so the folder name is stable across machines.)
}

/**
 * Every project dolly has seen, and what was decided about it.
 *
 * Two jobs. First, keeping a store outside its repo has to survive the next
 * command, and the repo is exactly where that answer cannot be written — a
 * pointer file in a repo the user asked to keep clean defeats the choice. So
 * the mapping lives next to the stores it points at.
 *
 * Second, `local` is recorded explicitly rather than implied by the absence of
 * an entry. Otherwise "deliberately in the repo" and "never set up" look
 * identical, and there is nowhere to answer "which projects does dolly know".
 *
 * It is deliberately *descriptive, not authoritative*: resolution consults it
 * only when no `.dolly/` was found on disk. A directory that exists cannot be
 * wrong about existing, while an entry can be stale in every direction — store
 * deleted, project moved, dotfiles half-synced onto a new machine.
 *
 * Paths are keyed by realpath, so a symlinked or bind-mounted checkout resolves
 * to the same entry instead of quietly getting a second store.
 */
export interface ProjectEntry {
  /** project root this entry describes */
  path: string;
  /** true when the store lives inside the project — committed, shared */
  local: boolean;
  /** absolute store root */
  store: string;
  created: string;
}

export interface ProjectIndex {
  [projectPath: string]: ProjectEntry;
}

export function projectKey(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Read tolerantly: the first shape of this file mapped a path straight to a
 * store root, and was only ever written for out-of-repo stores. Normalising on
 * read means no migration — the entry gains its fields the next time it is
 * written.
 */
export function readProjectIndex(file = indexFile(), forUpdate = false): ProjectIndex {
  // an index that fails to parse reads as empty, but is never written back as
  // empty — that would forget every project at once
  const raw = forUpdate
    ? readJsonForUpdate<Record<string, unknown>>(file, {})
    : readJson<Record<string, unknown>>(file, {});
  const out: ProjectIndex = {};
  for (const [k, v] of Object.entries(raw)) {
    // Stored values are tilde-encoded for portability; expand them to absolute
    // for the current home so callers get real paths. The map KEY stays as
    // written (tilde), matching the tilde keys lookups compute.
    if (typeof v === 'string' && v) {
      out[k] = { path: tildeExpand(k), local: false, store: tildeExpand(v), created: '' };
      continue;
    }
    if (v && typeof v === 'object') {
      const e = v as Partial<ProjectEntry>;
      if (typeof e.store === 'string' && e.store) {
        out[k] = {
          path: tildeExpand(typeof e.path === 'string' && e.path ? e.path : k),
          local: e.local === true,
          store: tildeExpand(e.store),
          created: typeof e.created === 'string' ? e.created : '',
        };
      }
    }
  }
  return out;
}

/**
 * Write the index back tilde-encoded. readProjectIndex hands callers an
 * absolute-path view for convenience; this is its inverse, so a store synced to
 * another home still resolves. Keys are already tilde-encoded.
 */
function writeProjectIndex(file: string, index: ProjectIndex): void {
  const out: Record<string, ProjectEntry> = {};
  for (const [k, e] of Object.entries(index)) {
    out[k] = { ...e, path: tildeEncode(e.path), store: tildeEncode(e.store) };
  }
  writeJson(file, out);
}

export function projectEntry(project: string, file = indexFile()): ProjectEntry | null {
  const index = readProjectIndex(file);
  const key = entryKeyIn(index, project);
  return key ? index[key] : null;
}

/**
 * Record what this project's store is and whether it lives in the repo.
 * A no-op when nothing changed, so it can be called on any write without
 * rewriting a global file on every command.
 */
export function recordProject(
  project: string,
  opts: { store: string; local: boolean },
  file = indexFile(),
): void {
  let index: ProjectIndex;
  try {
    index = readProjectIndex(file, true);
  } catch (err) {
    // the registry is descriptive, not authoritative: a broken one must not
    // block the write that triggered this, and must not be overwritten either
    process.stderr.write(`dolly: not recording this project — ${(err as Error).message}\n`);
    return;
  }
  // Global stores key on the repo's shared identity so every worktree agrees;
  // local stores stay per-path (a committed .dolly is a per-worktree fact).
  // Both keys are tilde-encoded for portability.
  const key = opts.local ? localKey(project) : globalKey(project);
  // In-memory the index is absolute (readProjectIndex expanded it); keep next
  // absolute too so dedup compares like with like. writeProjectIndex re-encodes.
  const next: ProjectEntry = {
    path: tildeExpand(key),
    local: opts.local,
    store: path.resolve(opts.store),
    created: index[key]?.created || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
  const prev = index[key];
  if (prev && prev.local === next.local && prev.store === next.store && prev.created === next.created) {
    return;
  }
  index[key] = next;
  writeProjectIndex(file, index);
  // Opting a repo into a global store is the moment ~/.dolly/projects starts
  // holding data worth backing up, so make it a git repo now (once, lazily).
  // Local stores live in their own repo and need no backup here.
  if (!opts.local) ensureRepo(projectsDir());
}

/**
 * The entry for a project, whether it was recorded local (keyed per path) or
 * global (keyed on the shared repo identity). Checking both means every helper
 * resolves the same entry from any worktree of the repo.
 */
function entryKeyIn(index: ProjectIndex, project: string): string | null {
  const local = localKey(project);
  if (local in index) return local;
  const global = globalKey(project);
  return global in index ? global : null;
}

export function forgetProject(project: string, file = indexFile()): void {
  const index = readProjectIndex(file, true);
  const key = entryKeyIn(index, project);
  if (!key) return;
  delete index[key];
  writeProjectIndex(file, index);
}

/**
 * The registry and the disk disagree: a `.dolly/` was found in the project, but
 * the recorded decision points somewhere else that also exists.
 *
 * Reachable in ordinary use — go private, then pull a branch where a teammate
 * committed `.dolly/`. Either resolution surprises someone, so dolly resolves to
 * the repo (the shared choice, and the one a whole team can see) and reports the
 * disagreement rather than picking in silence.
 */
export function storeConflict(
  loc: StoreLocation,
  file = indexFile(),
): { recorded: ProjectEntry; using: string } | null {
  if (loc.kind !== 'found') return null;
  const index = readProjectIndex(file);
  // only a private store can clash; with none recorded, finding this repo's
  // key (a git call) is wasted on every command and hook
  if (!Object.values(index).some((e) => !e.local)) return null;
  const key = entryKeyIn(index, loc.project);
  const entry = key ? index[key] : undefined;
  if (!entry || entry.local) return null;
  if (path.resolve(entry.store) === path.resolve(loc.root)) return null;
  if (!isProjectStore(entry.store)) return null;
  return { recorded: entry, using: loc.root };
}

/**
 * `~/.dolly` is dolly's own home (identity cache + `projects/`), never a
 * project store — otherwise every project under $HOME would resolve to it.
 */
function isProjectStore(p: string): boolean {
  if (p === path.join(dollyHome(), STORE_DIRNAME)) return false;
  if (p === path.join(dollyHome(), LEGACY_STORE_DIRNAME)) return false;
  return isDir(p) && (exists(path.join(p, 'config.json')) || isDir(path.join(p, TASKS)));
}

/**
 * Where this project's store lives. Precedence, nearest first:
 *   DOLLY_DIR → a real `.dolly/` found walking up → a linked store for that
 *   same directory → repo root → `~/.dolly/projects/<name>-<hash>`.
 *
 * Both directory tests happen at every level of the walk, so "nearest wins"
 * holds across the two mechanisms: a `.dolly/` sitting in a directory beats an
 * index entry for that directory, and either beats anything further up.
 */
export function locateStore(cwd = process.cwd()): StoreLocation {
  // asked by the version gate, the conflict warning, the update notice, the
  // command and session start alike: once per command is enough
  const key = `locate\u0000${path.resolve(cwd)}\u0000${process.env.DOLLY_DIR ?? ''}\u0000${dollyHome()}`;
  return { ...runMemo(key, () => locate(cwd)) };
}

function locate(cwd: string): StoreLocation {
  const env = process.env.DOLLY_DIR?.trim();
  if (env) {
    const root = path.resolve(env);
    return { root, kind: 'env', project: repoRoot(cwd) ?? cwd };
  }
  // Read the registry once for the whole walk. Reading it per level meant one
  // `dolly board` from a deep directory re-read the same file 26 times: every
  // ancestor, times every locateStore() call a command makes.
  const index = readProjectIndex();
  let dir = path.resolve(cwd);
  for (;;) {
    for (const name of [STORE_DIRNAME, LEGACY_STORE_DIRNAME]) {
      const candidate = path.join(dir, name);
      if (isProjectStore(candidate)) {
        return {
          root: candidate,
          kind: 'found',
          project: dir,
          legacy: name === LEGACY_STORE_DIRNAME,
        };
      }
    }
    const entry = index[localKey(dir)];
    if (entry && isProjectStore(entry.store)) {
      return { root: entry.store, kind: 'linked', project: dir };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // A linked worktree never walks up to the main checkout's root, so a shared
  // global store keyed on the repo identity is not reachable by the ancestor
  // walk. Look it up directly. Restricted to global entries (local:false) so a
  // per-path local entry is never hijacked across worktrees.
  const gid = repoIdentity(cwd);
  if (gid) {
    const g = index[globalKey(cwd)];
    if (g && !g.local && isProjectStore(g.store)) {
      // the project is THIS worktree, not the main checkout: git (--auto-files)
      // and transcript lookup must see the files and sessions of where you are.
      // The store key is the shared identity either way.
      return { root: g.store, kind: 'linked', project: repoRoot(cwd) ?? gid };
    }
  }
  const root = repoRoot(cwd);
  if (root) return { root: path.join(root, STORE_DIRNAME), kind: 'repo', project: root };
  const project = gid ?? path.resolve(cwd);
  return { root: globalStoreFor(project), kind: 'global', project };
}

/**
 * Move a store, task memory intact. This is the only copy of the user's
 * history, so: refuse a destination that already holds anything, copy before
 * removing, and verify the task directories arrived — a truncated copy that
 * then deletes the source is the one failure this must never have.
 */
export function moveStore(from: string, to: string): void {
  if (!isDir(from)) throw new Error(`no store at ${from}`);
  if (path.resolve(from) === path.resolve(to)) return;
  if (exists(to) && fs.readdirSync(to).length) throw new Error(`destination is not empty: ${to}`);

  const before = listDirs(path.join(from, TASKS));
  ensureDir(path.dirname(to));
  noteWrite();
  fs.cpSync(from, to, { recursive: true });

  const after = listDirs(path.join(to, TASKS));
  if (before.length !== after.length || before.some((d, i) => d !== after[i])) {
    fs.rmSync(to, { recursive: true, force: true });
    throw new Error(`copy verification failed (${before.length} task(s) in, ${after.length} out) — nothing moved`);
  }
  fs.rmSync(from, { recursive: true, force: true });
}

export class Store {
  readonly root: string;
  readonly project: string;
  readonly kind: StoreLocation['kind'];
  /** a pre-rename `.dollie/` store — readable, but `dolly migrate` should move it */
  readonly legacy: boolean;
  readonly config: Config;
  private _identity?: Identity;

  constructor(loc: StoreLocation) {
    this.root = loc.root;
    this.project = loc.project;
    this.kind = loc.kind;
    this.legacy = Boolean(loc.legacy);
    this.config = loadConfig(loc.root);
  }

  static open(cwd = process.cwd()): Store {
    return new Store(locateStore(cwd));
  }

  get exists(): boolean {
    return isDir(this.root);
  }

  get configPath(): string {
    return path.join(this.root, 'config.json');
  }

  /** gitignored, per-machine. Identity and anything else that must not be shared. */
  get localConfigPath(): string {
    return path.join(this.root, LOCAL_CONFIG);
  }

  saveLocal(patch: Record<string, unknown>): void {
    const cur = readJsonForUpdate<Record<string, unknown>>(this.localConfigPath, {});
    writeJson(this.localConfigPath, { ...cur, ...patch });
  }

  get tasksDir(): string {
    return path.join(this.root, TASKS);
  }

  get identity(): Identity {
    if (!this._identity) this._identity = resolveIdentity(this.project, this.config.user);
    return this._identity;
  }

  get user(): string {
    return this.identity.user;
  }

  /**
   * Create what a store needs. `chosen`: a person picked this store just now
   * (`dolly init`), so it is recorded even over a different recorded choice.
   */
  init(chosen = false): void {
    ensureDir(this.tasksDir);
    if (!exists(this.configPath)) writeJson(this.configPath, DEFAULT_CONFIG);
    const ignore = path.join(this.root, '.gitignore');
    const want = REQUIRED_IGNORES;
    const have = readTextOr(ignore).split('\n').map((l) => l.trim());
    const missing = want.filter((l) => !have.includes(l));
    if (missing.length) {
      const base = readTextOr(ignore);
      writeText(ignore, `${base}${base && !base.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`);
    }
    const attrs = missingAttributes(this.root);
    if (attrs.length) {
      const file = path.join(this.root, '.gitattributes');
      const base = readTextOr(file);
      const head = base ? '' : '# dolly: append-only files merge as a union, so git never stops on them\n';
      writeText(file, `${base}${base && !base.endsWith('\n') ? '\n' : ''}${head}${attrs.join('\n')}\n`);
    }
    const readme = path.join(this.root, 'README.md');
    if (!exists(readme)) {
      writeText(readme, storeReadme(this.inProject, this.project));
    }
    // Register the project the first time anything writes to its store, so
    // `dolly projects` sees a repo that was set up before the registry existed,
    // or cloned from a teammate, without anyone running a command for it.
    // `recordProject` is a no-op when nothing changed, so this is not a global
    // write on every command. A DOLLY_DIR store was pinned by the environment
    // rather than chosen, so it is left out. A repo `.dolly/` that appeared
    // where the user had recorded a private store is not chosen either:
    // recording it on the first write made the clash vanish after one warning
    // and published everything after it — it stays reported until `dolly init`.
    const clash = !chosen && storeConflict({ root: this.root, kind: this.kind, project: this.project });
    if (this.kind !== 'env' && !clash) {
      recordProject(this.project, { store: this.root, local: this.inProject });
    }
  }

  /** does the store live inside the project it describes? */
  get inProject(): boolean {
    return path.dirname(path.resolve(this.root)) === path.resolve(this.project);
  }

  /**
   * Save a config built from `this.config`. Returns the keys that went to
   * local.json instead of the shared file.
   */
  saveConfig(next: Config): string[] {
    // `user` is per-person and lives in the gitignored local config; writing it
    // here would reintroduce the misattribution this split exists to prevent.
    // `redact` and widening capture switches are per-person for the same
    // reason a committed value must not decide them (see CAPTURE_SWITCHES).
    const { user: _user, redact, ...shared } = next;
    // `next` was built from the in-memory config, which falls back to defaults
    // when config.json does not parse; saving it would erase both sides of a
    // merge conflict
    const raw = readJsonForUpdate<Record<string, any>>(this.configPath, {});
    const local = readJsonForUpdate<Record<string, any>>(this.localConfigPath, {});
    const sharedReindex: Record<string, unknown> = { ...DEFAULT_CONFIG.reindex, ...(raw.reindex ?? {}) };
    const localReindex: Record<string, unknown> = { ...(local.reindex ?? {}) };
    const toLocal: string[] = [];
    for (const [k, narrow] of Object.entries(CAPTURE_SWITCHES) as [keyof Config['reindex'], boolean][]) {
      const v = next.reindex[k];
      if (v === this.config.reindex[k]) continue;
      // narrowing is everyone's; a local value would shadow it for this user
      if (v === narrow) {
        sharedReindex[k] = v;
        if (k in localReindex) localReindex[k] = v;
      } else {
        localReindex[k] = v;
        toLocal.push(`reindex.${k}`);
      }
    }
    if (redact !== undefined && redact !== this.config.redact) toLocal.push('redact');
    // install.scope is the person's own (see installScope): the shared file
    // never gains a "global" from here, whatever it already holds
    const scope = next.install?.scope ?? 'local';
    const sharedInstall = { ...(shared.install ?? DEFAULT_CONFIG.install), scope: raw.install?.scope === 'global' ? 'global' : 'local' };
    if (scope !== this.config.install.scope) toLocal.push('install.scope');
    writeJson(this.configPath, { ...shared, install: sharedInstall, reindex: sharedReindex });
    const patch: Record<string, unknown> = {};
    if (JSON.stringify(localReindex) !== JSON.stringify(local.reindex ?? {})) patch.reindex = localReindex;
    if (toLocal.includes('redact')) patch.redact = redact;
    if (toLocal.includes('install.scope')) patch.install = { ...(local.install ?? {}), scope };
    if (Object.keys(patch).length) this.saveLocal(patch);
    return toLocal;
  }

  /** every task dir under tasks/ */
  taskDirs(): { dir: string; rel: string }[] {
    const out: { dir: string; rel: string }[] = [];
    for (const name of listDirs(this.tasksDir)) {
      out.push({ dir: path.join(this.tasksDir, name), rel: `${TASKS}/${name}` });
    }
    return out;
  }

  loadTasks(): Task[] {
    return this.loadTasksReport().tasks;
  }

  /**
   * Every readable task, and the ones that are not with the reason. One task
   * whose log or task.md is damaged must cost that task, never the store: the
   * board, every other task, session start and the MCP server keep working.
   */
  loadTasksReport(): { tasks: Task[]; broken: BrokenTask[] } {
    // through the task cache: each task is folded again only when one of its
    // files changed (core/taskcache.ts)
    return scanTasks(this);
  }

  /** {@link resolveMatch}, when how it matched does not matter */
  resolve(ref: string, mode: RefMode = 'read'): Task {
    return this.resolveMatch(ref, mode).task;
  }

  /**
   * Resolve a user-supplied reference — `current` / `@` for the active task,
   * else exact id ("7", "0007", or a hash), slug or title, else a hash prefix
   * or a run of whole words only one title or slug has. Those name a task.
   *
   * Past them a read still guesses — substring, prefix, a fuzzy subsequence —
   * and reports `closest` so the caller can say what it picked. A write does
   * not: any 3-letter word is a subsequence of some title, and
   * `status billing working` once reopened a finished task nobody meant. It
   * throws {@link LooseRef} with the candidates instead.
   *
   * Ambiguity is {@link AmbiguousRef} carrying the ranked candidates, so an
   * interactive caller can offer a picker while a scripted one prints them.
   */
  resolveMatch(ref: string, mode: RefMode = 'read'): { task: Task; match: RefMatch } {
    const tasks = this.loadTasks();
    if (!tasks.length) throw new Error('no tasks yet — run `dolly new "<title>"`');
    ref = ref.trim();

    if (ref === 'current' || ref === '@' || ref === '.') {
      const active = currentTask(tasks, this.config, { session: currentSessionId(), user: this.user });
      if (!active) {
        const idle = tasks.filter((t) => activeStatuses(this.config).includes(t.meta.status)).length;
        throw new Error(
          idle
            ? `no current task — ${idle} open task(s) went idle over ${this.config.staleDays}d; name one by id, or \`dolly status <ref> working\` picks it up`
            : 'no active task (none in working/validating/planning)',
        );
      }
      return { task: active, match: 'current' };
    }

    const exact = exactRef(ref, tasks);
    if (exact && 'task' in exact) return exact;
    // two tasks with one title is a tie whatever the mode; a word two titles
    // share is one only for a write — a read lets the ranker try to break it
    if (exact && (exact.kind === 'name' || mode === 'write')) {
      const rankedTied = this.rank(ref, exact.tied).map((x) => x.task);
      throw new AmbiguousRef(ref, rankedTied.length === exact.tied.length ? rankedTied : exact.tied);
    }

    const ranked = this.rank(ref, tasks);
    if (!ranked.length) {
      const dead = this.loadTasksReport().broken.find((b) => path.basename(b.dir).startsWith(ref));
      if (dead) throw new Error(`task ${path.basename(dead.dir)} cannot be read — ${dead.reason}`);
      throw new Error(`no task matching "${ref}"`);
    }
    if (mode === 'write') throw new LooseRef(ref, ranked.map((x) => x.task));
    if (ranked.length === 1) return { task: ranked[0].task, match: 'closest' };
    // a clear winner is not ambiguous: an exact title beats "Memo command v2",
    // and a literal match beats every fuzzy one. Only a tie inside the best
    // tier — or fuzzy hits alone — needs a human to pick.
    const [best, next] = ranked;
    if (best.score >= LITERAL_TIER && tierOf(best.score) > tierOf(next.score)) return { task: best.task, match: 'closest' };
    throw new AmbiguousRef(ref, ranked.map((x) => x.task));
  }

  nextId(): string {
    const taken = new Set(this.taskDirs().map((d) => path.basename(d.dir).split('-')[0]));
    for (;;) {
      const id = newHashId();
      if (!taken.has(id)) return id;
      // 28^8 ≈ 3.8×10^11 — a collision is rare, regenerating is free
    }
  }

  /**
   * Ranked candidate tasks for a reference that was not an exact hit.
   * Multi-word needles are supported — `dolly context hash ids` should find
   * "Hash task ids", and the separators make it possible. Empty when nothing
   * plausibly matches.
   */
  search(ref: string, tasks: Task[] = this.loadTasks()): Task[] {
    return this.rank(ref, tasks).map((x) => x.task);
  }

  private rank(ref: string, tasks: Task[]): { task: Task; score: number }[] {
    if (!tasks.length || ref === 'current' || ref === '@' || ref === '.') return [];
    const needle = ref.toLowerCase().trim();
    if (!needle) return [];
    const scored: { task: Task; score: number }[] = [];
    for (const t of tasks) {
      const title = t.meta.title.toLowerCase();
      const slug = t.meta.slug.toLowerCase();
      let score: number | null = null;
      if (title === needle) score = 6000;
      else if (title.startsWith(needle)) score = 5000;
      else if (slug.startsWith(needle)) score = 4500;
      else if (title.includes(needle)) score = 4000;
      // a hash prefix is a real way to name a task; `rel` is not — it carries
      // the literal `tasks/` segment, so matching it made `tasks` ambiguous
      // against the entire board
      else if (slug.includes(needle) || t.meta.id.toLowerCase().startsWith(needle)) score = 3500;
      else {
        const f = fuzzyBest(ref, [t.meta.title, t.meta.slug]);
        // threshold keeps one-letter typos from matching half the board
        if (f !== null && f >= FUZZY_MIN_SCORE) score = Math.min(f, LITERAL_TIER - 1);
      }
      if (score !== null) scored.push({ task: t, score });
    }
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        b.task.meta.updated.localeCompare(a.task.meta.updated) ||
        a.task.meta.id.localeCompare(b.task.meta.id),
    );
    return scored;
  }
}

/** lowest score of a literal (non-fuzzy) match — fuzzy scores sit below it */
const LITERAL_TIER = 3500;

/** fuzzy scores all share one tier; literal matches are tiered by kind */
function tierOf(score: number): number {
  return score >= LITERAL_TIER ? score : 0;
}

/**
 * Merge rules the store's own .gitattributes must hold. The two logs and the
 * dreams are append-only, one record per line, so a union of both sides is
 * exactly the right merge. task.md and the steps renderings are generated from
 * those logs: a union never stops a merge on them, and whatever it makes of
 * them is rendered again (or, if it holds text the logs do not, reported).
 */
export const REQUIRED_ATTRIBUTES = [
  'tasks/*/log.jsonl merge=union',
  'tasks/*/task.md merge=union',
  'tasks/*/context/steps.jsonl merge=union',
  'tasks/*/context/steps.md merge=union',
  'tasks/*/context/steps.compacted.md merge=union',
  'dreams/*.md merge=union',
];

export function missingAttributes(root: string): string[] {
  const have = readTextOr(path.join(root, '.gitattributes'))
    .split('\n')
    .map((l) => l.trim());
  return REQUIRED_ATTRIBUTES.filter((l) => !have.includes(l));
}

/** entries the store's own .gitignore must contain */
export const REQUIRED_IGNORES = [LOCAL_CONFIG, '*.tmp-*', '.local/', '.claude/', '.cursor/', '.codex/'];

/** ignore entries not yet present — a store written by an older dolly lacks them */
export function missingIgnores(root: string): string[] {
  const have = readTextOr(path.join(root, '.gitignore'))
    .split('\n')
    .map((l) => l.trim());
  return REQUIRED_IGNORES.filter((l) => !have.includes(l));
}

/**
 * The version stamped in the store, or 1 for a store old enough to predate the
 * stamp being read at all. An absent config.json means a fresh store, which is
 * current by definition.
 */
export function storeVersion(root: string): number {
  if (!exists(path.join(root, 'config.json'))) return STORE_VERSION;
  // a config that exists but does not parse is NOT a v1 store: guessing 1 made
  // the auto-migrator stamp `{"version":6}` over a merge conflict — erasing both
  // sides, and walking past the newer-store guard
  const raw = readJsonForUpdate<Partial<Config>>(path.join(root, 'config.json'), {});
  const v = Number(raw.version);
  return Number.isFinite(v) && v > 0 ? v : 1;
}

export function stampVersion(root: string, version: number): void {
  const raw = readJsonForUpdate<Record<string, unknown>>(path.join(root, 'config.json'), {});
  writeJson(path.join(root, 'config.json'), { ...raw, version });
}

/**
 * Switches that decide how much of a conversation lands in the store, and the
 * value of each that captures LESS. The shared config is committed — a
 * teammate or a cloned repo writes it — so it may only narrow capture for
 * everyone; widening it (thinking blocks, auto-log off the `working` status)
 * is each person's own call, in their gitignored local.json.
 */
export const CAPTURE_SWITCHES: Record<keyof Config['reindex'], boolean> = {
  autoLog: false,
  autoLogOnlyWhenWorking: true,
  includeThinking: false,
};

function captureConfig(shared: unknown, local: unknown): Config['reindex'] {
  const sh = (shared && typeof shared === 'object' ? shared : {}) as Record<string, unknown>;
  const lo = (local && typeof local === 'object' ? local : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_CONFIG.reindex };
  for (const [k, narrow] of Object.entries(CAPTURE_SWITCHES) as [keyof Config['reindex'], boolean][]) {
    if (typeof lo[k] === 'boolean') out[k] = lo[k] as boolean;
    else if (sh[k] === narrow) out[k] = narrow;
  }
  return out;
}

/**
 * Where install writes by default. A committed `install.scope: "global"` is
 * not honoured: it would let a teammate's — or a hostile — repo make a bare
 * `dolly install` or `dolly init --yes` write into the cloner's home config.
 * Only the person's own local.json (or `--global`) may choose global.
 */
export function installScope(local: unknown): Config['install']['scope'] {
  const lo = local && typeof local === 'object' ? (local as Record<string, unknown>).scope : undefined;
  return lo === 'global' ? 'global' : 'local';
}

/** the shared config asks for a global install, which is ignored — said by install and doctor */
export function sharedGlobalScope(root: string): boolean {
  const raw = readJson<Partial<Config>>(path.join(root, 'config.json'), {});
  return raw.install?.scope === 'global';
}

export function loadConfig(root: string): Config {
  const raw = readJson<Partial<Config>>(path.join(root, 'config.json'), {});
  const local = readJson<Partial<Config>>(path.join(root, LOCAL_CONFIG), {});
  // A `user` in the shared config is ignored on purpose — see LOCAL_CONFIG.
  // `dolly migrate` moves a stale one out and reports it. So is a shared
  // `redact`, and a shared capture switch that widens: see CAPTURE_SWITCHES.
  const { redact: _sharedRedact, ...shared } = raw;
  return {
    ...DEFAULT_CONFIG,
    ...shared,
    dream: { ...DEFAULT_CONFIG.dream, ...(raw.dream ?? {}) },
    install: { ...DEFAULT_CONFIG.install, ...(raw.install ?? {}), scope: installScope(local.install) },
    reindex: captureConfig(raw.reindex, local.reindex),
    statuses: raw.statuses?.length ? raw.statuses : DEFAULT_CONFIG.statuses,
    planSections: raw.planSections?.length ? raw.planSections : DEFAULT_CONFIG.planSections,
    user: local.user ?? null,
    redact: local.redact !== false,
  };
}

/** a `user` sitting in the shared config, which would misattribute teammates */
export function sharedUserLeak(root: string): string | null {
  const raw = readJson<Partial<Config>>(path.join(root, 'config.json'), {});
  return typeof raw.user === 'string' && raw.user.trim() ? raw.user.trim() : null;
}

/**
 * The files a task is read from, and the files rendered from them — what a
 * cache of loaded tasks must key on (mtime + size). `sources` alone decide the
 * folded task: meta and body come from log.jsonl (task.md only for a task
 * without one), the body's step refs and every step body from
 * context/steps.jsonl (steps.md, steps.compacted.md and the pre-0.2
 * context/steps/ directory only for a task the v10 migration has not
 * reached). `renderings` decide only whether a re-render or import is due.
 * spec.md and plan.md are read whole by the commands that show them and are
 * not part of the fold. One more input, time: an event stamped more than
 * FUTURE_SLACK_MS ahead stops being ignored once its time comes.
 */
export function taskSourceFiles(dir: string): { sources: string[]; renderings: string[] } {
  const ctx = path.join(dir, 'context');
  const sources: string[] = [];
  const renderings: string[] = [];
  if (hasEventLog(dir)) {
    sources.push(path.join(dir, 'log.jsonl'));
    renderings.push(path.join(dir, 'task.md'));
  } else sources.push(path.join(dir, 'task.md'));
  if (hasStepLog(dir)) {
    sources.push(path.join(ctx, 'steps.jsonl'));
    renderings.push(path.join(ctx, 'steps.md'), path.join(ctx, 'steps.compacted.md'));
  } else sources.push(path.join(ctx, 'steps.md'), path.join(ctx, 'steps.compacted.md'), path.join(ctx, 'steps'));
  return { sources, renderings };
}

/** a task whose record cannot be used: the reason goes on the board and to `doctor` */
export interface BrokenTask {
  dir: string;
  rel: string;
  reason: string;
}

export function readTaskDir(dir: string, rel: string): Task | null {
  return readTaskDirAt(dir, rel).task;
}

/**
 * {@link readTaskDir} as of `now`, and the span of time the answer holds for
 * (see log.foldWindow) — what the task cache keeps it for.
 */
export function readTaskDirAt(dir: string, rel: string, now = Date.now()): { task: Task | null; from: number; until: number } {
  // a task with a log is read from the log: task.md is its rendering, never
  // parsed back — a merge that garbled it, or a hand edit, changes nothing
  if (hasEventLog(dir)) {
    const events = readEventsReport(dir, now).events;
    const f = fold(events, stepRefs(dir), now);
    if (f) {
      const why = metaProblem(f.meta);
      if (why) throw new Error(`log.jsonl folds to a task dolly cannot use: ${why}`);
      return { task: { meta: f.meta, dir, rel, body: f.body }, ...foldWindow(events, now) };
    }
    // no usable base: read the last rendering, and writes are refused (saveTask)
    if (!exists(path.join(dir, 'task.md'))) throw new Error('log.jsonl has no usable base line and there is no task.md to read instead');
  }
  const always = { from: -Infinity, until: Infinity };
  const file = path.join(dir, 'task.md');
  if (!exists(file)) return { task: null, ...always };
  const raw = readTextOr(file);
  const { front, body } = parseFrontmatter(raw);
  const base = path.basename(dir);
  // ids are sequential numbers (pre-v6) or 8-char hashes; the slug follows the
  // first dash. The frontmatter stays the authority when present; a directory
  // that does not split falls back to its whole name, never to an empty id.
  const dash = base.indexOf('-');
  const dirId = dash > 0 && /^[\da-z]+$/i.test(base.slice(0, dash)) ? base.slice(0, dash) : base;
  const dirSlug = dash > 0 ? base.slice(dash + 1) : base;
  const meta: TaskMeta = {
    id: String(front.id ?? dirId),
    slug: String(front.slug ?? dirSlug),
    title: String(front.title ?? dirSlug),
    status: String(front.status ?? 'todo'),
    owner: String(front.owner ?? 'unknown'),
    collaborators: toStrArray(front.collaborators),
    tags: toStrArray(front.tags),
    steps: Number(front.steps ?? 0) || 0,
    spec_version: Number(front.spec_version ?? 1) || 1,
    created: String(front.created ?? ''),
    updated: String(front.updated ?? front.created ?? ''),
    sessions: toStrArray(front.sessions),
  };
  if (typeof front.digest === 'string' && front.digest.trim()) meta.digest = front.digest.trim();
  // the id names directories and the status is printed: neither may be prose
  const why = metaProblem(meta) ?? statusProblem(meta.status);
  if (why) throw new Error(`task.md frontmatter: ${why}`);
  return { task: { meta, dir, rel, body }, ...always };
}

function toStrArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x) => x != null).map(String);
  if (typeof v === 'string' && v.trim()) return [v.trim()];
  return [];
}

/**
 * Newest activity first. Timestamps are second-precision, so events inside the
 * same second tie — break by id descending so ordering is deterministic rather
 * than dependent on directory read order.
 */
export function byRecency(a: Task, b: Task): number {
  return b.meta.updated.localeCompare(a.meta.updated) || b.meta.id.localeCompare(a.meta.id);
}

export interface CurrentContext {
  /** the running conversation: a task it already wrote to wins outright */
  session?: string | null;
  /** your own tasks before a teammate's in a shared store */
  user?: string;
}

/**
 * The task an agent is presumed to be working on right now.
 *
 * Global recency alone was wrong in two ways: in a shared store it picked a
 * teammate's task, and with two conversations in one repo each one's turns
 * landed on whichever task the other touched last.
 */
export function currentTask(tasks: Task[], config: Config, ctx: CurrentContext = {}): Task | null {
  if (ctx.session) {
    const linked = sessionTask(tasks, ctx.session, config);
    if (linked) return linked;
  }
  const priority = activeStatuses(config);
  // a task idle for weeks is not what a fresh conversation is "on" — offering
  // it put a 3-month-old task in front of every new session
  const live = tasks.filter((t) => priority.includes(t.meta.status) && !isStale(t, config));
  // the same person under another handle (config `aliases`) is still you
  const me = new Set(ctx.user ? handlesOf(config, ctx.user) : []);
  const mine = (t: Task) => !ctx.user || me.has(t.meta.owner) || t.meta.collaborators.some((c) => me.has(c));
  for (const pool of ctx.user ? [live.filter(mine), live] : [live]) {
    for (const status of priority) {
      const hits = pool.filter((t) => t.meta.status === status).sort(byRecency);
      if (hits.length) return hits[0];
    }
  }
  return null;
}

/** a task in an active status nobody touched in `config.staleDays` days (a todo is a backlog, not idle) */
export function isStale(task: Task, config: Config, now = Date.now()): boolean {
  const days = Number(config.staleDays);
  if (!(days > 0) || !activeStatuses(config).includes(task.meta.status)) return false;
  const at = Date.parse(task.meta.updated || task.meta.created);
  return Number.isFinite(at) && at < now - days * 86_400_000;
}

/** statuses a task is "being worked" in, most committed first */
export function activeStatuses(config: Config): string[] {
  return [...new Set(['working', config.reviewStatus, 'planning'])].filter((s) => config.statuses.includes(s));
}

/**
 * The task this conversation is on: one it wrote to, in an active status — a
 * `working` one first, else the most recently touched. A `todo` task never
 * qualifies: `dolly new "follow-up"` mid-work attaches the conversation too,
 * and letting that steal `current` sent every later `step current` to it.
 */
export function sessionTask(tasks: Task[], session: string, config: Config): Task | null {
  const active = activeStatuses(config);
  const rank = (t: Task) => (t.meta.status === 'working' ? 0 : 1);
  return (
    tasks
      .filter((t) => t.meta.sessions.includes(session) && active.includes(t.meta.status))
      .sort((a, b) => rank(a) - rank(b) || byRecency(a, b))[0] ?? null
  );
}

export function slugify(s: string, max = 48): string {
  const slug = s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
  return slug || 'task';
}
