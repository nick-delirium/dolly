/**
 * Secrets and home paths out of what dolly writes into the store.
 *
 * The store is committed. Auto-log, `reindex` and the plugin mirrors copy
 * prompts, agent messages and shell command lines into it verbatim, and an
 * agent's own `-m`/`--detail` quotes whatever it just ran: a `ghp_…` token,
 * `Authorization: Bearer …` and `PGPASSWORD=… psql` all landed in a store
 * unchanged. Everything a write records passes through {@link scrub} first; a
 * secret becomes `[redacted:<kind>]`.
 *
 * Precision matters as much as recall — this runs on every step an agent
 * writes, and step notes are full of hashes, ids, paths and fixtures. So a
 * value is redacted only when its SHAPE is a known credential (`ghp_`, `AKIA`,
 * a JWT, a key block), or when it sits right after a name that says it is one
 * (`DB_PASSWORD=`, `--password`, `Authorization:`, a URL's `user:pass@`). A
 * bare high-entropy string is never enough: git SHAs, uuids and base64
 * fixtures look exactly like that. Next to a name that only might be secret
 * (`*_KEY`, `auth`), the value must also look random.
 *
 * Idempotent: a `[redacted:…]` marker never matches again. Read-only forms
 * ({@link findSecrets}, {@link findHomePaths}, {@link storeTextProblems}) are
 * what `dolly doctor` scans the committed store with.
 */
import fs from 'node:fs';
import os from 'node:os';
import type { StoreProblem } from './problems.js';

export type SecretKind =
  | 'private-key'
  | 'github-token'
  | 'gitlab-token'
  | 'aws-key'
  | 'slack-token'
  | 'slack-webhook'
  | 'stripe-key'
  | 'openai-key'
  | 'anthropic-key'
  | 'google-key'
  | 'npm-token'
  | 'huggingface-token'
  | 'jwt'
  | 'auth-header'
  | 'bearer'
  | 'password-flag'
  | 'secret-value'
  | 'url-password';

export interface SecretHit {
  kind: SecretKind;
  /** offset of the secret value in the scanned text */
  index: number;
  length: number;
}

interface Span {
  start: number;
  end: number;
  kind: SecretKind;
}

/* ------------------------------ value tests ------------------------------ */

/** a value that stands for a secret rather than being one */
const PLACEHOLDER_WORDS = new Set([
  'xxx', 'xxxx', 'changeme', 'change-me', 'change_me', 'secret', 'secrets', 'password', 'passwd', 'token',
  'redacted', 'none', 'null', 'nil', 'undefined', 'true', 'false', 'yes', 'no', 'example', 'test', 'dummy',
  'placeholder', 'mypassword', 'pass', 'required', 'optional', 'string', 'value', 'foo', 'bar', 'empty',
  'hidden', 'masked', 'unset', 'default', 'env', 'tbd', 'todo',
]);

function isPlaceholder(v: string): boolean {
  const s = v.trim();
  if (!s) return true;
  // a reference to a secret, not the secret: $VAR, ${{ secrets.X }}, <token>, {token}, %VAR%, [redacted:…]
  if (/^[$<{%[(*@`]/.test(s)) return true;
  if (/^(process\.env|os\.environ|env\.|ENV\[|getenv|secrets\.)/i.test(s)) return true;
  if (/^(your|my|some)[-_ ]/i.test(s)) return true;
  if (/^(.)\1*$/.test(s)) return true; // xxxxxxxx, ********, ........
  if (elided(s)) return true;
  return PLACEHOLDER_WORDS.has(s.toLowerCase());
}

/**
 * Shortened or masked on purpose — an example in prose, not a credential:
 * `sk-live-…`, `ghp_...`, `sk-****1234`, `ghp_xxxxxxxx`. No generated key
 * holds an ellipsis or a run of asterisks, and none is its prefix followed by
 * one letter repeated. Looked for anywhere in the value, because prose wraps
 * an example: `Bearer sk-live-…` in backticks ends in a backtick, not in the
 * ellipsis — that is how a brief's own example was reported as a secret.
 */
function elided(s: string): boolean {
  if (/…|\.\.\./.test(s)) return true;
  if (/\*{4,}|•{3,}/.test(s)) return true;
  const bare = s.replace(/[`'")\]}>.,;:!?]+$/, '');
  return /^[A-Za-z]+(?:[-_][A-Za-z]+)*[-_]?([xX*])\1{3,}$/.test(bare);
}

/**
 * Code that names the secret instead of holding it: a call, a member access
 * (`config.password`), a type (`apiKey: ApiKey`, `token: Promise<string>`),
 * a path or URL (`forgotPassword: /forgot`).
 */
function isCodeRef(v: string): boolean {
  return (
    /[(<>|]/.test(v) ||
    /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/.test(v) ||
    /^[A-Z][A-Za-z]*(\[\])?$/.test(v) ||
    /^(https?:\/\/|\.{0,2}\/)/.test(v)
  );
}

function entropy(s: string): number {
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * Looks machine-generated: long, letters AND digits, high entropy. Used only
 * next to a name that might be secret — never on its own, where it would take
 * every SHA and uuid in a note.
 */
function randomish(v: string): boolean {
  return v.length >= 16 && /\d/.test(v) && /[A-Za-z]/.test(v) && entropy(v) >= 3.0;
}

/** mixed case and digits — what generated API keys have and English words do not */
function keyLike(v: string): boolean {
  return /\d/.test(v) && /[a-z]/.test(v) && /[A-Z]/.test(v);
}

/* ------------------------------ secret names ----------------------------- */

const STRONG_PARTS = new Set([
  'password', 'passwd', 'pwd', 'passphrase', 'secret', 'secrets', 'token', 'credential', 'credentials',
  'apikey', 'privatekey', 'accesskey', 'secretkey', 'authtoken', 'accesstoken', 'refreshtoken', 'clientsecret',
]);
const KEY_PAIRS = new Set(['api', 'access', 'secret', 'private', 'signing', 'encryption', 'master', 'client', 'auth', 'session', 'refresh', 'bearer']);
const PAIR_TAILS = new Set(['key', 'token', 'secret']);
/** a last word that makes the name about the secret, not the secret itself */
const NOT_THE_VALUE = new Set([
  'file', 'files', 'path', 'dir', 'length', 'len', 'min', 'max', 'limit', 'limits', 'count', 'size', 'ttl',
  'expiry', 'expires', 'expiration', 'timeout', 'name', 'names', 'id', 'ids', 'type', 'header', 'prefix', 'env',
  'var', 'field', 'column', 'url', 'uri', 'endpoint', 'policy', 'required', 'enabled', 'mode', 'format', 'regex',
  'pattern', 'label', 'placeholder', 'hint', 'rotation', 'store', 'provider', 'manager', 'version', 'arn', 'ref',
  'error', 'errors', 'message', 'msg', 'text', 'title', 'description', 'desc', 'tooltip', 'prompt', 'help', 'input',
  'form', 'button', 'reset', 'confirm', 'confirmation', 'strength', 'validator', 'validation', 'changed', 'updated',
  'invalid', 'missing', 'visible', 'route', 'page', 'link', 'icon',
]);

/** `DB_PASSWORD`, `clientSecret`, `x-api-key` → lowercase words */
function nameParts(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** 'strong': the name says the value is a secret; 'weak': it might be; null: it is not */
function secretName(name: string): 'strong' | 'weak' | null {
  const parts = nameParts(name);
  if (!parts.length || NOT_THE_VALUE.has(parts[parts.length - 1])) return null;
  for (let i = 0; i < parts.length; i++) {
    // whole words, or one run together with a prefix: PGPASSWORD, csrftoken — never `tokens`
    if (STRONG_PARTS.has(parts[i]) || [...STRONG_PARTS].some((w) => w.length >= 5 && parts[i].endsWith(w))) return 'strong';
    if (i > 0 && PAIR_TAILS.has(parts[i]) && KEY_PAIRS.has(parts[i - 1])) return 'strong';
  }
  if (parts.includes('key') || parts.includes('auth') || parts.includes('pat')) return 'weak';
  return null;
}

/* --------------------------------- rules --------------------------------- */

type Rule = (text: string, out: Span[]) => void;

/** every match of a regex whose whole match is the secret — unless it is a masked example (`ghp_xxxx…`) */
function shape(re: RegExp, kind: SecretKind, test?: (m: RegExpExecArray) => boolean): Rule {
  return (text, out) => {
    for (const m of text.matchAll(re)) {
      if (test && !test(m as RegExpExecArray)) continue;
      if (elided(m[0])) continue;
      out.push({ start: m.index!, end: m.index! + m[0].length, kind });
    }
  };
}

/** every match of a regex whose named group `v` is the secret */
function valued(re: RegExp, kind: SecretKind, test: (v: string, m: RegExpExecArray) => boolean): Rule {
  return (text, out) => {
    for (const m of text.matchAll(re)) {
      const v = m.groups?.v ?? m.groups?.v1 ?? m.groups?.v2;
      if (v === undefined || !test(v, m as RegExpExecArray)) continue;
      const start = m.index! + m[0].lastIndexOf(v);
      out.push({ start, end: start + v.length, kind });
    }
  };
}

const RULES: Rule[] = [
  // a key block, header to footer; a truncated one, header and its base64 lines
  shape(/-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----(?:[\s\S]*?-----END \1-----|(?:\s*[A-Za-z0-9+/=:-]{16,})*)/g, 'private-key'),
  shape(/\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g, 'github-token'),
  shape(/\bglpat-[A-Za-z0-9_-]{20,}/g, 'gitlab-token'),
  shape(/\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g, 'aws-key'),
  shape(/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, 'slack-token'),
  shape(/https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_/-]{20,}/g, 'slack-webhook'),
  shape(/\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g, 'stripe-key'),
  shape(/\bsk-ant-[A-Za-z0-9_-]{20,}/g, 'anthropic-key'),
  // `sk-` alone also starts words (`sk-learn-compatible`): a generated key is mixed case with digits
  shape(/\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, 'openai-key', (m) => keyLike(m[0].slice(3))),
  shape(/\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, 'google-key'),
  shape(/\bnpm_[A-Za-z0-9]{36}\b/g, 'npm-token'),
  shape(/\bhf_[A-Za-z0-9]{34,}\b/g, 'huggingface-token'),
  // header.payload(.signature): both halves are base64 of `{"`
  shape(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?/g, 'jwt'),

  // Authorization: Bearer|Basic|Token <credential> — or a bare credential that looks like one
  valued(
    /\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?<scheme>(?:bearer|basic|token|digest|apikey|api-key)\s+)?(?<v>[^\s"',;]+)/gi,
    'auth-header',
    (v, m) => !isPlaceholder(v) && !isCodeRef(v) && (m.groups?.scheme ? v.length >= 8 : randomish(v)),
  ),
  valued(/\bbearer\s+(?<v>[A-Za-z0-9._~+/-]{20,}=*)/gi, 'bearer', (v) => !isPlaceholder(v) && randomish(v)),

  // --password hunter2, --token=abc; never --password-file or a following flag
  valued(
    /(?<![\w-])--(?:password|passwd|pwd|token|api-key|apikey|access-token|auth-token|client-secret|secret-key|private-key)(?:=|\s+)(?<q>["']?)(?<v>[^\s"']+)\k<q>/gi,
    'password-flag',
    (v) => !v.startsWith('-') && !isPlaceholder(v),
  ),
  // mysql's -pSECRET (attached; a bare -p prompts) and sshpass -p SECRET
  valued(/\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n]{0,300}?\s-p(?<v>[^\s'"-][^\s'"]*)/g, 'password-flag', (v) => !isPlaceholder(v)),
  valued(/\bsshpass\s+-p\s*(?<q>["']?)(?<v>[^\s"']+)\k<q>/g, 'password-flag', (v) => !isPlaceholder(v)),

  // scheme://user:PASSWORD@host
  valued(/\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:(?<v>[^\s@/]+)@/gi, 'url-password', (v) => !isPlaceholder(v)),

  // NAME=value with no spaces: env vars, dotenv lines, shell prefixes, query strings
  valued(
    /(?<![\w.-])(?<name>[A-Za-z_][A-Za-z0-9_.-]{0,99})=(?:(?<dq>")(?<v1>[^"\n]*)"|(?<sq>')(?<v2>[^'\n]*)'|(?<v>[^\s"'`&;|<>)]+))/g,
    'secret-value',
    () => true,
  ),
  // name: "value" / name = 'value' / "name": "value" — code, JSON, YAML, TOML
  valued(
    /(?<![\w.-])["']?(?<name>[A-Za-z_][A-Za-z0-9_.-]{0,99})["']?\s*(?::=|[:=])\s*(?<q>["'])(?<v>[^"'\n]{1,512})\k<q>/g,
    'secret-value',
    () => true,
  ),
  // a YAML/dotenv line that is only `name: value`, and an unquoted value that looks generated
  valued(/^[ \t]*(?:-[ \t]+)?(?<name>[A-Za-z_][A-Za-z0-9_.-]{0,99})[ \t]*[:=][ \t]*(?<v>[^\s"'`;,]+)[ \t]*[;,]?[ \t]*$/gm, 'secret-value', () => true),
  valued(/(?<![\w.-])["']?(?<name>[A-Za-z_][A-Za-z0-9_.-]{0,99})["']?[ \t]*(?::=|[:=])[ \t]*(?<v>[A-Za-z0-9+/_.~-]{16,}=*)/g, 'secret-value', () => true),
];

/**
 * The three assignment rules share one decision, made here rather than in
 * each regex: does the name say secret, and is the value one?
 */
function assignmentOk(text: string, s: Span): boolean {
  const before = text.slice(Math.max(0, s.start - 200), s.start);
  const m = /(?<name>[A-Za-z_][A-Za-z0-9_.-]{0,99})["']?\s*(?::=|[:=])\s*["']?$/.exec(before);
  if (!m?.groups) return false;
  const kind = secretName(m.groups.name);
  if (!kind) return false;
  const v = text.slice(s.start, s.end);
  const sep = before.slice(m.index + m.groups.name.length);
  const quoted = /["']$/.test(sep);
  const spaced = /\s/.test(sep);
  if (isPlaceholder(v)) return false;
  if (!quoted && isCodeRef(v)) return false;
  // a route or a URL is where the secret is used, quoted or not
  if (/^(https?:\/\/|\.{0,2}\/)/.test(v)) return false;
  if (kind === 'weak') return randomish(v);
  // a short number next to a token name is a count or a flag, not a token
  if (/^\d{1,5}$/.test(v)) return /pass|pwd|secret/.test(m.groups.name.toLowerCase());
  // `password = getPassword` is code; `TOKEN=abc` and `token: "abc"` are values
  if (spaced && !quoted && !randomish(v)) return lineIsOnlyThis(text, s);
  return v.length >= 3;
}

/** `password: hunter2` on a line of its own — YAML, not a sentence that starts "Token: rotated…" */
function lineIsOnlyThis(text: string, s: Span): boolean {
  const lineStart = text.lastIndexOf('\n', s.start - 1) + 1;
  const lineEnd = text.indexOf('\n', s.end);
  const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
  return /^[ \t]*(?:-[ \t]+)?[A-Za-z_][A-Za-z0-9_.-]{0,99}[ \t]*[:=][ \t]*[^\s;,]+[ \t]*[;,]?[ \t]*$/.test(line);
}

/* ---------------------------------- api ---------------------------------- */

const MARKER = /\[redacted:[a-z-]+\]/g;

function spans(text: string): Span[] {
  const found: Span[] = [];
  for (const rule of RULES) rule(text, found);
  // never inside a marker already written: that is what keeps a second pass a no-op
  const markers = [...text.matchAll(MARKER)].map((m) => [m.index!, m.index! + m[0].length]);
  const kept = found.filter(
    (s) =>
      s.end > s.start &&
      !markers.some(([a, b]) => s.start < b && s.end > a) &&
      (s.kind !== 'secret-value' || assignmentOk(text, s)),
  );
  // earliest first, the longer of two at one place; an overlap keeps the first
  kept.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Span[] = [];
  for (const s of kept) {
    const last = out[out.length - 1];
    if (last && s.start < last.end) continue;
    out.push(s);
  }
  return out;
}

/** every secret in `text`, without changing it */
export function findSecrets(text: string): SecretHit[] {
  return spans(text).map((s) => ({ kind: s.kind, index: s.start, length: s.end - s.start }));
}

/** `text` with every secret replaced by `[redacted:<kind>]`; hits index the ORIGINAL text */
export function scrub(text: string): { text: string; hits: SecretHit[] } {
  const found = spans(text);
  if (!found.length) return { text, hits: [] };
  let out = '';
  let at = 0;
  for (const s of found) {
    out += `${text.slice(at, s.start)}[redacted:${s.kind}]`;
    at = s.end;
  }
  out += text.slice(at);
  return { text: out, hits: found.map((s) => ({ kind: s.kind, index: s.start, length: s.end - s.start })) };
}

/* ------------------------------- home paths ------------------------------ */

/**
 * The spellings of this user's home: $HOME, os.homedir(), and their realpaths
 * (macOS hands out /var/… for what is really /private/var/…). Never `/`.
 */
export function homeDirs(): string[] {
  const out = new Set<string>();
  for (const h of [process.env.HOME, os.homedir()]) {
    if (!h) continue;
    out.add(h.replace(/\/+$/, ''));
    try {
      out.add(fs.realpathSync(h).replace(/\/+$/, ''));
    } catch {
      /* a home that does not exist has no other spelling */
    }
  }
  return [...out].filter((h) => h.length > 1).sort((a, b) => b.length - a.length);
}

function homeRe(homes: string[]): RegExp | null {
  if (!homes.length) return null;
  const alt = homes.map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  // whole path segments only: home /home/bob never matches /home/bobby
  return new RegExp(`(?<![\\w.-])(?:${alt})(?=$|[/\\s"'\`)\\]},:;])`, 'g');
}

/** where an absolute path under the user's home appears in `text` */
export function findHomePaths(text: string, homes = homeDirs()): number[] {
  const re = homeRe(homes);
  return re ? [...text.matchAll(re)].map((m) => m.index!) : [];
}

/** `/Users/alice/proj/x` → `~/proj/x`: a teammate's username is nobody's business in a commit */
export function tildeHome(text: string, homes = homeDirs()): string {
  const re = homeRe(homes);
  return re ? text.replace(re, '~') : text;
}

/** what a write records: secrets scrubbed, then the home directory as `~` */
export function scrubText(text: string, homes = homeDirs()): string {
  return tildeHome(scrub(text).text, homes);
}

/**
 * Text on its way into the store. Machine-derived text (transcripts, imports,
 * auto-log) is always scrubbed; what a person or agent wrote on purpose is
 * scrubbed unless they turned it off in their local.json (`redact: false`).
 */
export function forStore(store: { config: { redact?: boolean } }, text: string, machine?: boolean): string;
export function forStore(store: { config: { redact?: boolean } }, text: string | undefined, machine?: boolean): string | undefined;
export function forStore(store: { config: { redact?: boolean } }, text: string | undefined, machine = false): string | undefined {
  if (text === undefined || !text) return text;
  return machine || store.config.redact !== false ? scrubText(text) : text;
}

/* -------------------------------- doctor --------------------------------- */

function lineOf(text: string, index: number): number {
  let n = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

/**
 * Problems for one committed file: each secret (never echoed — the kind and
 * the line only) and each absolute path under the home directory.
 */
export function storeTextProblems(file: string, text: string, homes = homeDirs()): StoreProblem[] {
  const out: StoreProblem[] = [];
  for (const h of findSecrets(text)) {
    const a = /^[aeiou]/.test(h.kind) ? 'an' : 'a';
    out.push({ severity: 'error', code: 'secret', file, line: lineOf(text, h.index), message: `looks like ${a} ${h.kind} — rotate it, then rewrite the history that holds it` });
  }
  for (const i of findHomePaths(text, homes)) {
    out.push({ severity: 'warning', code: 'home-path', file, line: lineOf(text, i), message: 'an absolute path under a home directory (names its user); write it as ~ or repo-relative' });
  }
  return out;
}
