/**
 * On-disk schema version of a store.
 *
 * 1 — 0.1.x: context/spec.vN.md appendices, context/steps/NNNN.md per step
 * 2 — the dollie -> dolly rename: directory name and parsed block markers
 * 3 — merged layout: one spec.md with history, one steps.md with every entry
 * 4 — identity split out of the shared config into gitignored local.json
 * 5 — housekeeping removed: archive/YYYY-MM/ flattened back into tasks/
 * 6 — sequential ids rewritten to random hash ids
 * 7 — housekeeping leftovers dropped; step bodies may move to steps.compacted.md
 * 8 — task.md rendered from an append-only log.jsonl; step ids carry their author
 * 9 — log.jsonl events v2: logical clock, line-level Log and criteria ops, spec
 *     version as a max (no file changes — the stamp keeps a v8 dolly from writing)
 * 10 — step bodies recorded in context/steps.jsonl; steps.md and
 *     steps.compacted.md rendered from it; new step ids carry a random suffix
 *
 * Bump this and add a Migration whenever the layout changes. A store stamped
 * higher than this is from a newer dolly and must not be written to.
 */
export const STORE_VERSION = 10;

export const DEFAULT_STATUSES = [
  'todo',
  'planning',
  'working',
  'validating',
  'done',
] as const;

export type Status = string;

export interface TaskMeta {
  id: string;
  slug: string;
  title: string;
  status: Status;
  owner: string;
  collaborators: string[];
  tags: string[];
  steps: number;
  spec_version: number;
  created: string;
  updated: string;
  /** Claude Code session ids this task was worked in, oldest first */
  sessions: string[];
  /**
   * Legacy: the digest (`.dolly/digests/<slug>.md`) an older dolly rolled this
   * task into. Nothing sets it any more; it is only carried through saves so a
   * rewrite never drops a key a teammate's store still has.
   */
  digest?: string;
}

export interface Task {
  meta: TaskMeta;
  /** absolute path of the task directory */
  dir: string;
  /** relative path from the store root, e.g. tasks/0001-oauth-login */
  rel: string;
  /** raw body of task.md, frontmatter stripped */
  body: string;
}

export interface InstallConfig {
  /**
   * Where `dolly init` / `dolly install` write agent instructions.
   * local  = this project (.claude/, .cursor/, CLAUDE.md, AGENTS.md, …)
   * global = your user config (~/.claude/, ~/.claude.json, …)
   */
  scope: 'local' | 'global';
  /** register the MCP server for agents that support it */
  mcp: boolean;
  /** install session-start / turn-end hooks where the agent has them */
  hooks: boolean;
}

export interface ReindexConfig {
  /**
   * Append a mechanical step for each finished turn that the agent did not log
   * itself. Driven by the Stop hook, so "log every major point" needs no
   * discipline from the agent — it only has to improve on the summary.
   */
  autoLog: boolean;
  /** only auto-log while the task is actively being worked */
  autoLogOnlyWhenWorking: boolean;
  /** capture raw reasoning in imports. Verbose and often superseded — see docs */
  includeThinking: boolean;
}

export interface DreamConfig {
  /**
   * Session start says when a dream is due (work since the last one, over a
   * day old). A nudge only — dreams are always written on purpose.
   */
  nudge: boolean;
}

export interface Config {
  /** on-disk schema version; see STORE_VERSION */
  version: number;
  statuses: Status[];
  /** statuses that mean "agent finished, human must check" */
  reviewStatus: Status;
  doneStatus: Status;
  /** sections a plan must fill before `dolly plan check` passes */
  planSections: string[];
  dream: DreamConfig;
  /**
   * Days without activity after which an open task stops being offered as
   * "current" to a conversation that never wrote to it, and the board flags
   * it. 0 turns it off.
   */
  staleDays: number;
  install: InstallConfig;
  reindex: ReindexConfig;
  /** override the auto-detected identity */
  user?: string | null;
  /**
   * Shared, optional: canonical handle → the person's other handles. Folded
   * when read (board, `--mine`, current, step numbers); history is never
   * rewritten. See identity.aliasMap.
   */
  aliases?: Record<string, string[]>;
  /**
   * Scrub secrets and the home directory out of what is written (core/redact.ts).
   * Local-only: read from local.json, never from the shared config — a
   * committed `false` would turn it off for everyone who clones. Absent = on.
   */
  redact?: boolean;
}

export const DEFAULT_CONFIG: Config = {
  version: STORE_VERSION,
  statuses: [...DEFAULT_STATUSES],
  reviewStatus: 'validating',
  doneStatus: 'done',
  planSections: [
    'Problem',
    'Goal',
    'Scope',
    'Success Criteria',
    'Changes',
    'Risks',
    'Test Plan',
    'Open Questions',
  ],
  dream: {
    nudge: true,
  },
  staleDays: 14,
  install: {
    scope: 'local',
    // every supported agent has a shell and the instructions teach the CLI; the
    // MCP server is the same surface again, paid in tool schemas every session
    mcp: false,
    hooks: true,
  },
  reindex: {
    autoLog: true,
    autoLogOnlyWhenWorking: true,
    includeThinking: false,
  },
  user: null,
};
