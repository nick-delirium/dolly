/**
 * What `dolly install` wrote outside the store, and where the previous
 * versions of what it changed were kept.
 *
 * Install used to decide what was its own by name: everything under a
 * `skills/dolly/` directory, every `dolly-*.md` beside the user's commands.
 * It deleted a user's notes in the first and the user's own commands in the
 * second. The manifest records instead, per file, exactly which bytes dolly
 * left there (a hash), which parts of a shared file are dolly's (an
 * instruction block, a JSON key, a hook entry, a TOML block, its lines in a
 * git hook) and what the file was before dolly first touched it — so nothing
 * is ever removed or replaced unless dolly can prove it wrote it, and
 * uninstall can put a shared file back exactly as it was.
 *
 * Per user, in dolly's own home (`~/.dolly/install/`): it describes this
 * machine's installs, local ones included, keyed by absolute path. Installs
 * made before it existed (dolly ≤1.0) are recognised by content instead —
 * see core/shipped.ts.
 *
 * Registering something new that install writes: write it through the
 * Footprint (src/footprint.ts) — `file()`, `block()`, `json()`, `toml()` or
 * `script()` — and it is recorded here, pruned, refreshed, reported by
 * `dolly doctor` and removed by `dolly uninstall` with no further code. A new
 * KIND of write also needs its plan in src/uninstall.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { JsonFileError, ensureDir, readJsonForUpdate, writeText } from './fsx.js';
import { dollyHome } from './home.js';

export type Scope = 'local' | 'global';

/** one `dolly install <agent>` into one scope, with the options it ran with */
export interface InstallRecord {
  agent: string;
  scope: Scope;
  /** the project a local install was for; null for a global one */
  project: string | null;
  mcp: boolean;
  hooks: boolean;
  version: string;
  at: string;
}

/** a part of a shared JSON file that is dolly's */
export type JsonPart =
  /** a key dolly set; `prev` is what the key held before dolly first set it */
  | { key: string[]; prev?: unknown }
  /** a hook entry dolly added, matched by its exact command */
  | { hook: string; command: string };

export type FileKind = 'file' | 'block' | 'json' | 'toml' | 'script';

export type Before = { absent: true } | { hash: string; backup: string };

export interface FileEntry {
  /** file: the whole file is dolly's. block/json/toml/script: only the recorded part of it */
  kind: FileKind;
  agents: string[];
  scope: Scope;
  project: string | null;
  /** a directory dolly owns outright that this file sits in: emptied directories up to it go with the file */
  root?: string;
  /** sha-256 of the whole file as dolly last left it */
  hash: string;
  /**
   * The file before dolly first changed it, while that is still a valid way
   * back: dropped once the file changes under dolly with dolly's part in it.
   */
  before?: Before;
  parts?: JsonPart[];
  /** directories dolly created to write this file: removed with it, once empty */
  dirs?: string[];
  version: string;
  at: string;
}

export interface Manifest {
  format: 1;
  installs: InstallRecord[];
  files: Record<string, FileEntry>;
}

export const emptyManifest = (): Manifest => ({ format: 1, installs: [], files: {} });

export function installDir(): string {
  return path.join(dollyHome(), '.dolly', 'install');
}

export function manifestFile(): string {
  return path.join(installDir(), 'manifest.json');
}

/**
 * The manifest, or why it cannot be used. A manifest that does not parse is
 * never replaced by an empty one: that would forget what dolly owns.
 */
export function readManifest(): { manifest: Manifest; error: string | null } {
  try {
    const raw = readJsonForUpdate<Partial<Manifest>>(manifestFile(), emptyManifest());
    if (raw.format !== 1 || typeof raw.files !== 'object' || !raw.files || !Array.isArray(raw.installs)) {
      return { manifest: emptyManifest(), error: `${manifestFile()} is not a dolly install manifest (format ${String(raw.format)})` };
    }
    return { manifest: raw as Manifest, error: null };
  } catch (err) {
    if (err instanceof JsonFileError) return { manifest: emptyManifest(), error: err.message };
    throw err;
  }
}

/**
 * Change the manifest: read fresh, apply, write — so two installs running at
 * once lose at most each other's entries for the same file, never the file.
 * Refuses (returns the reason) when the manifest on disk cannot be read.
 */
export function updateManifest(fn: (m: Manifest) => void): string | null {
  const { manifest, error } = readManifest();
  if (error) return error;
  fn(manifest);
  manifest.installs.sort((a, b) => a.agent.localeCompare(b.agent) || a.scope.localeCompare(b.scope) || String(a.project).localeCompare(String(b.project)));
  ensurePrivateDir(installDir());
  writeText(manifestFile(), `${JSON.stringify(manifest, null, 2)}\n`, { durable: true, aside: true, mode: 0o600 });
  return null;
}

/** entries are keyed by absolute path; this is the key */
export const keyOf = (file: string) => path.resolve(file);

function ensurePrivateDir(dir: string): void {
  ensureDir(dir);
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
}

let runDir: string | null = null;

/**
 * This run's backup directory: `~/.dolly/install/backups/<stamp>-<pid>/`, a
 * file kept at its absolute path below it. Private: what it holds is user
 * config, tokens and all.
 */
export function backupDir(): string {
  if (!runDir) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    runDir = path.join(installDir(), 'backups', `${stamp}-${process.pid}`);
  }
  return runDir;
}

/** keep a copy of `content` (what `file` holds now) before dolly changes it; returns where */
export function backupText(file: string, content: string): string {
  const abs = path.resolve(file);
  const rel = abs.replace(/^[A-Za-z]:/, '').replace(/^[\\/]+/, '');
  const dest = path.join(backupDir(), rel);
  ensurePrivateDir(path.join(installDir(), 'backups'));
  ensurePrivateDir(backupDir());
  ensureDir(path.dirname(dest));
  writeText(dest, content, { aside: true, mode: 0o600 });
  return dest;
}

/** move a whole directory into this run's backups; returns where */
export function backupMove(dir: string): string {
  const abs = path.resolve(dir);
  const rel = abs.replace(/^[A-Za-z]:/, '').replace(/^[\\/]+/, '');
  const dest = path.join(backupDir(), rel);
  ensurePrivateDir(path.join(installDir(), 'backups'));
  ensurePrivateDir(backupDir());
  ensureDir(path.dirname(dest));
  try {
    fs.renameSync(abs, dest);
  } catch {
    fs.cpSync(abs, dest, { recursive: true });
    fs.rmSync(abs, { recursive: true, force: true });
  }
  return dest;
}

/** did a backup land this run? (for the one line install prints about them) */
export function backupsMade(): string | null {
  return runDir && fs.existsSync(runDir) ? runDir : null;
}

/** is `p` inside `dir` (or `dir` itself)? */
export function inside(p: string, dir: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
