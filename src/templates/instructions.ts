/**
 * Agent-facing instructions. Caveman register — articles and filler dropped,
 * every command, path and gate kept exact.
 */
export const AGENT_BLOCK = `## dolly — task memory for this repo

Task memory lives in the dolly store — usually \`.dolly/\`, committed; \`dolly whoami\` prints where. Your task is one slice of an ongoing codebase: read state, never guess it. Never hand-edit the store — use the CLI. Full guide: the **dolly** skill, or \`dolly guide\`.

- **Before code on a task:** \`dolly context <ref>\` (id, slug or fuzzy title; omitted = \`current\`). Session-start text is only an index. Unfamiliar area: \`dolly project\` (what is true about this repo), \`dolly why a.ts b.ts\` (tasks that touched that code, and what they decided). Before re-deciding anything: \`dolly recall <words>\` (every note, spec, plan answer; \`--kind decision\`).
- **Pick up work:** \`dolly status <ref> working\` — also attaches this conversation, so auto-log follows it.
- **Log every major step** (slice landed, bug root-caused, approach dropped): \`dolly step current -m "<outcome, not the request>" --auto-files --detail-file <notes.md>\`. Notes = handoff for an agent with zero context: decisions, dead ends, what next.
- **Spec changed:** \`dolly spec current --short "<2-5 lines>" --file <spec.md> --reason "<why>"\` — the old version is kept.
- **Finished:** \`dolly status current validating --note "<what the human must check>"\`. Never set \`done\` — the human does.
- **Feature, not a one-liner:** plan first — **dolly-planning** skill, \`dolly plan start "<title>"\`. Small fix: \`dolly new "<title>" --short "..."\`.
- Durable fact about the codebase → \`dolly project set "<Section>" --text "..."\`. What this task did → a step.
- Store newer than your dolly → writes are refused: upgrade dolly, never work around it.`;

export const MCP_SERVER = {
  command: 'dolly',
  args: ['mcp'],
};

/**
 * The block as installed: AGENT_BLOCK under a one-line version stamp, so
 * `dolly doctor` can tell a block an older dolly wrote (stale: refresh it)
 * from one a newer dolly wrote (leave it: upgrade instead). The stamp sits
 * inside the markers, which stay exactly what dolly 1.0 matches — an older
 * dolly still finds the block and replaces it rather than appending another.
 */
export function stampedBlock(version: string, block = AGENT_BLOCK): string {
  return `<!-- dolly ${version} -->\n${block}`;
}

const STAMP = /^<!-- dolly (\d+\.\d+\.\d+[^\s]*) -->\n?/;

/** a block's body split into its stamp (null before 1.1) and its text */
export function readStamp(body: string): { version: string | null; text: string } {
  const t = body.trim();
  const m = STAMP.exec(t);
  return m ? { version: m[1], text: t.slice(m[0].length).trim() } : { version: null, text: t };
}

/** wording an older block taught that no longer works — said by name in `dolly doctor` */
export const REMOVED_IN_BLOCKS: [needle: string, what: string][] = [
  ['dolly related --files', 'teaches `dolly related --files`, which was removed (it is `dolly why <file...>` now)'],
  ['dolly_plan_start', 'names the MCP tool `dolly_plan_start`, which does not exist (it is `dolly_plan` with action start)'],
];
