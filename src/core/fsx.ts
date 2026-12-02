import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * How many writes this process has made. A value derived from the store and
 * kept for the rest of a command (the located store, the scanned tasks) is
 * only reused while this has not moved: a command that writes and then reads
 * again must see its own write.
 */
let generation = 0;

export function writeGeneration(): number {
  return generation;
}

/** for writes that bypass the helpers below (a whole store copied or moved) */
export function noteWrite(): void {
  generation++;
}

export function exists(p: string): boolean {
  try {
    fs.statSync(p);
    return true;
  } catch {
    return false;
  }
}

export function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function ensureDir(p: string): void {
  fs.mkdirSync(p, { recursive: true });
}

export function readTextOr(p: string, fallback = ''): string {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return fallback;
  }
}

/**
 * Where a write to `p` should land. A symlinked CLAUDE.md or a dotfiles-managed
 * settings.json must be written through, not replaced by a regular file — the
 * rename below would otherwise swap the link for a copy and leave the real file
 * untouched.
 */
function writeTarget(p: string): string {
  try {
    if (!fs.lstatSync(p).isSymbolicLink()) return p;
  } catch {
    return p;
  }
  try {
    return fs.realpathSync(p);
  } catch {
    // dangling link: write where it points, creating the file
    return path.resolve(path.dirname(p), fs.readlinkSync(p));
  }
}

/**
 * Write via temp file + rename so a crashed run never leaves a half file.
 *
 * `durable` also flushes the data before the rename and the directory after
 * it: without that a power loss can leave the new name pointing at an empty
 * file. It costs a few milliseconds a write, so it is for files that are the
 * only copy of what they hold (spec.md, plan.md, the brief, config, a new
 * record) — not for renderings, which are rebuilt from their record anyway.
 */
export function writeText(
  p: string,
  data: string,
  opts: { durable?: boolean; aside?: boolean; mode?: number } = {},
): void {
  // `aside`: a file nothing derived from the store depends on (an identity
  // cache, session boundaries) — it does not make this command re-read
  if (!opts.aside) generation++;
  const target = writeTarget(p);
  ensureDir(path.dirname(target));
  // the rename below replaces the file, and with it its mode and owner: a
  // ~/.claude.json or ~/.codex/config.toml kept 0600 came back 0644. An
  // existing file keeps both; a new one gets `mode` (umask still applies)
  let prev: fs.Stats | null = null;
  try {
    prev = fs.statSync(target);
  } catch {
    /* a new file */
  }
  const tmp = `${target}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', prev ? 0o600 : (opts.mode ?? 0o666));
  try {
    if (prev) {
      fs.fchmodSync(fd, prev.mode & 0o7777);
      if (typeof process.getuid === 'function' && (prev.uid !== process.getuid() || prev.gid !== process.getgid?.())) {
        try {
          fs.fchownSync(fd, prev.uid, prev.gid);
        } catch {
          /* only root may give a file away; the mode is what protects it */
        }
      }
    }
    fs.writeSync(fd, data, null, 'utf8');
    if (opts.durable) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target);
  if (opts.durable) syncDir(path.dirname(target));
}

/** sha-256 of a text, hex: how install proves a file holds exactly what it wrote */
export function hashText(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** make a rename or a new file durable; not every platform can open a directory */
function syncDir(dir: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    /* Windows, some network filesystems */
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

export class AppendFailed extends Error {
  constructor(file: string) {
    super(`a write to ${file} did not land (disk full? file replaced underneath?) — nothing after it was written; retry`);
    this.name = 'AppendFailed';
  }
}

/**
 * Append one line to an append-only file, durably, and check it landed.
 *
 * A crash mid-append leaves a torn last line with no newline. A blind append
 * then glued the next record onto it — one unparseable line, and a write
 * reported as a success was lost. So: a missing final newline is supplied
 * first (the torn line stays torn, on its own), the record goes in with its
 * own newline, the data is flushed, and the file must end with it.
 */
export function appendLine(file: string, line: string): void {
  if (/[\r\n]/.test(line)) throw new Error('internal: an appended record must be one line');
  generation++;
  ensureDir(path.dirname(file));
  const fd = fs.openSync(file, 'a+');
  const rec = Buffer.from(`${line}\n`, 'utf8');
  try {
    const size = fs.fstatSync(fd).size;
    let lead = Buffer.alloc(0);
    if (size > 0) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) lead = Buffer.from('\n');
    }
    fs.writeSync(fd, Buffer.concat([lead, rec]));
    fs.fsyncSync(fd);
    const end = fs.fstatSync(fd).size;
    const tail = Buffer.alloc(rec.length);
    if (end >= rec.length) fs.readSync(fd, tail, 0, rec.length, end - rec.length);
    if (end < rec.length || !tail.equals(rec)) throw new AppendFailed(file);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Every line of a file, in order, without holding the whole file as one
 * string — a transcript can pass V8's largest string (~512 MB), and read
 * whole it came back as nothing. A missing or unreadable file has no lines.
 */
export function forEachLine(file: string, fn: (line: string) => void): void {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return;
  }
  try {
    const chunk = Buffer.alloc(1 << 20);
    let rest: Buffer[] = [];
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      let start = 0;
      for (let i = chunk.indexOf(0x0a, 0); i !== -1 && i < n; i = chunk.indexOf(0x0a, i + 1)) {
        const piece = chunk.subarray(start, i);
        // split on the byte, decode the whole line: a multi-byte character
        // never straddles a newline
        fn(rest.length ? Buffer.concat([...rest, piece]).toString('utf8') : piece.toString('utf8'));
        rest = [];
        start = i + 1;
      }
      if (start < n) rest.push(Buffer.from(chunk.subarray(start, n)));
    }
    if (rest.length) fn(Buffer.concat(rest).toString('utf8'));
  } catch {
    /* a line past the string limit, or a read error: what was read stands */
  } finally {
    fs.closeSync(fd);
  }
}

/** the last line is not newline-terminated: a write was cut short */
export function hasTornTail(file: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (!size) return false;
    const last = Buffer.alloc(1);
    fs.readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * Tolerant read: missing or unparseable → `fallback`. Only for values that are
 * read and never written back (caches, display). Anything that is read, changed
 * and saved must use {@link readJsonForUpdate} — a fallback written back over a
 * file that merely failed to parse erases the user's whole config.
 */
export function readJson<T>(p: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export class JsonFileError extends Error {
  readonly file: string;
  /** the file parses once comments and trailing commas are stripped */
  readonly jsonc: boolean;
  constructor(file: string, jsonc: boolean) {
    super(
      jsonc
        ? `${file} has comments or trailing commas — dolly will not rewrite it and drop them`
        : `${file} is not valid JSON (merge conflict? truncated?) — fix it by hand; dolly will not overwrite it`,
    );
    this.name = 'JsonFileError';
    this.file = file;
    this.jsonc = jsonc;
  }
}

/**
 * Read a JSON file that is about to be modified and written back. Missing or
 * empty → `fallback`; present but unparseable → {@link JsonFileError}, never the
 * fallback.
 */
export function readJsonForUpdate<T>(p: string, fallback: T): T {
  let raw: string;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch {
    return fallback;
  }
  if (!raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    let jsonc = false;
    try {
      JSON.parse(stripJsonc(raw));
      jsonc = true;
    } catch {
      /* broken either way */
    }
    throw new JsonFileError(p, jsonc);
  }
}

/** drop `//` and block comments outside strings, and trailing commas */
export function stripJsonc(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

export function writeJson(p: string, data: unknown, opts: { aside?: boolean; mode?: number } = {}): void {
  writeText(p, `${JSON.stringify(data, null, 2)}\n`, { durable: !opts.aside, aside: opts.aside, mode: opts.mode });
}

export function listDirs(p: string): string[] {
  try {
    return fs
      .readdirSync(p, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

export function listFiles(p: string): string[] {
  try {
    return fs
      .readdirSync(p, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

export function rmrf(p: string): void {
  generation++;
  fs.rmSync(p, { recursive: true, force: true });
}

export function move(from: string, to: string): void {
  generation++;
  ensureDir(path.dirname(to));
  try {
    fs.renameSync(from, to);
  } catch {
    // cross-device fallback
    fs.cpSync(from, to, { recursive: true });
    rmrf(from);
  }
}

let primed: string | null = null;

/**
 * Read stdin now, before the store lock is taken, so the next
 * {@link readStdin} returns it without blocking. A command whose text comes
 * from a pipe that stays open would otherwise hold the lock for as long as
 * the pipe does.
 */
export function primeStdin(): void {
  if (primed === null) primed = readStdinRaw();
}

function readStdinRaw(): string {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Prime stdin, waiting for it at most `ms`. A harness that leaves the pipe
 * open (or never writes) must not hold a hook — and the host behind it — for
 * as long as the pipe lives: what arrived by the deadline is the payload. A
 * terminal is a person, and reads as nothing.
 */
export function primeStdinWithin(ms: number): Promise<void> {
  if (primed !== null) return Promise.resolve();
  let input: NodeJS.ReadStream;
  try {
    input = process.stdin;
    if (input.isTTY) {
      primed = '';
      return Promise.resolve();
    }
  } catch {
    primed = '';
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      primed = Buffer.concat(chunks).toString('utf8');
      // an open pipe left behind would keep the process alive
      try {
        input.destroy();
      } catch {
        /* already closed */
      }
      resolve();
    };
    const timer = setTimeout(finish, ms);
    input.on('data', (c: Buffer | string) => chunks.push(typeof c === 'string' ? Buffer.from(c) : c));
    input.on('end', finish);
    input.on('error', finish);
  });
}

/** stdin, once: a second read gets what a consumed stream gives — nothing */
export function readStdin(): string {
  if (primed !== null) {
    const out = primed;
    primed = '';
    return out;
  }
  return readStdinRaw();
}
