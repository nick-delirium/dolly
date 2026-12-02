/**
 * "Is there a human at a terminal?" — the one predicate that decides whether
 * dolly is allowed to talk to a person rather than to a machine.
 *
 * Two callers depend on it and must agree: the update notice (never nag an
 * agent) and the setup wizard (never prompt a stream nobody is reading). It
 * returns the *reason* rather than a boolean so a caller can put the reason in
 * its error message, and so it can be tested from inside the very agent it is
 * meant to stay quiet in — the environment is injected, never read off
 * `process.env` directly.
 */
export interface Env {
  [k: string]: string | undefined;
}

export interface TtyOpts {
  env?: Env;
  /** override the terminal test; both streams must be a TTY when omitted */
  isTty?: boolean;
}

/**
 * What agent harnesses put into the environment of the commands they run. A
 * terminal test alone is not enough: a harness whose shell tool allocates a
 * PTY passes it, and would then close tasks and walk `dolly review`.
 *
 * Sources, as of writing: CLAUDECODE / CLAUDE_CODE_ENTRYPOINT (Claude Code,
 * observed); GEMINI_CLI (Gemini CLI's shell-tool docs); PI_CODING_AGENT (pi's
 * environment-variables doc); CODEX_SANDBOX (Codex source, set under its
 * sandbox), CODEX_THREAD_ID, CURSOR_AGENT, CURSOR_EXTENSION_HOST_ROLE=agent-exec,
 * OPENCODE_CLIENT, CLINE_ACTIVE, AUGMENT_AGENT, GOOSE_TERMINAL (third-party
 * agent-detection libraries and forum reports, not the vendors' docs);
 * AI_AGENT and AGENT (the generic conventions some harnesses follow).
 * DOLLY_AGENT=1 is dolly's own: set it for any harness this list misses.
 * Deliberately absent: CURSOR_TRACE_ID and TERM_PROGRAM, which every terminal
 * inside the editor has, human or not.
 */
const AGENT_ENV: [name: string, matches: (v: string) => boolean][] = [
  ['DOLLY_AGENT', (v) => !/^(0|false|no)?$/i.test(v.trim())],
  ['CLAUDECODE', (v) => v === '1'],
  ['CLAUDE_CODE_ENTRYPOINT', Boolean],
  ['GEMINI_CLI', Boolean],
  ['PI_CODING_AGENT', Boolean],
  ['CODEX_SANDBOX', Boolean],
  ['CODEX_THREAD_ID', Boolean],
  ['CURSOR_AGENT', Boolean],
  ['CURSOR_EXTENSION_HOST_ROLE', (v) => v.trim() === 'agent-exec'],
  ['OPENCODE_CLIENT', Boolean],
  ['CLINE_ACTIVE', Boolean],
  ['AUGMENT_AGENT', Boolean],
  ['GOOSE_TERMINAL', Boolean],
  ['AI_AGENT', (v) => !/^(0|false|no)?$/i.test(v.trim())],
  ['AGENT', (v) => !/^(0|false|no)?$/i.test(v.trim())],
];

/** the agent marker this environment carries, or null */
export function agentMarker(env: Env = process.env): string | null {
  for (const [name, matches] of AGENT_ENV) {
    const v = env[name];
    if (v !== undefined && v !== '' && matches(v)) return name;
  }
  return null;
}

export function notAHuman(opts: TtyOpts = {}): string | null {
  const env = opts.env ?? process.env;
  if (env.CI) return 'CI';
  const marker = agentMarker(env);
  if (marker) return `running inside an agent (${marker} is set), not a terminal`;
  const tty = opts.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!tty) return 'not a terminal';
  return null;
}

/** convenience inverse, for the common `if (interactive())` shape */
export function interactive(opts: TtyOpts = {}): boolean {
  return notAHuman(opts) === null;
}
