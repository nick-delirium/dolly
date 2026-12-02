<!-- dolly spec · task vdzkvdxp -->
# Spec — Post-1.0 review fixes: merge-safe steps, safe refs, redaction, cache, doctor/uninstall, MCP roots, dolly pr

**current: v1** · updated 2026-12-01T13:18:11Z by @nick-delirium

<!-- dolly:spec-current -->
<!-- v1 · 2026-12-01T13:18:11Z · @nick-delirium -->

# dolly post-1.0 review — findings and work packages

Source: a full review on 2026-12-01 (dolly 1.0.0, store v8, 363 tests green). Line numbers are
against commit 35f0521 and will drift as packages land — search by symbol when they do.
"ran" = reproduced by running; "read" = confirmed by reading; "plausible" = not verified.
Every finding must be re-validated (reproduce it, ideally as a failing test) before it is fixed.
A finding that does not reproduce is reported as such, not "fixed".

Work packages run one after another in the same working tree. Each one leaves `npm test` green.

---

## WP0 — split cli.ts (mechanical)

`src/cli.ts` is 2,076 lines and the brief calls it "thin". Split it without changing behaviour:
a small `cli.ts` entry (arg parse, FLAGS, dispatch, version gate, lock) and command modules under
`src/commands/` (or similar), with hooks + session-start context + statusline in their own module
so they are unit-testable. `core/` still never prints. FLAGS stays the single flag registry.
No behaviour change, no flag change, all 363 tests untouched and green. Update the brief text in
`.dolly/project.md` ONLY by reporting the needed wording (do not edit the store).

---

## WP1 — integrity core: step storage, events, lock, fault isolation, safe writes

### 1.1 Union merge corrupts steps.md (ran, twice) — CRITICAL
`src/core/store.ts:706-711` (.gitattributes merge=union on steps.md), `src/core/task.ts:446-455`.
Two clones each log steps with detail on one task; `git merge` reports no conflict, and the step
blocks interleave: git's union hunk refinement collapses lines both sides share (`""`,
`- task status: working`, `- files: none`) and weaves the blocks around them. Block `0002-alice`
ends up containing bob's start marker; alice's detail sits inside bob's block. Same user on two
branches is worse: identical marker lines dedupe into one block with two headers. Rollup and
`reindex --rebuild` hunks are exposed the same way. `dolly context --full` then shows bodies
duplicated and misattributed, with no warning.

Design direction (yours to validate and decide — record the decision and the rejected options):
- Preferred candidate: the pattern v8 already uses for task.md. An append-only
  `context/steps.jsonl`, one JSON line per step (id, at, by, status, files, body, source, kind
  step|rollup|…), merge=union — lines are unique so union is exact. `steps.md` becomes a
  RENDERING of it (never parsed back, re-rendered on drift like task.md), so the human-readable
  markdown invariant and `path:line` recall hits keep working. Compaction becomes a state
  (covered-by-rollup) plus the rendered `steps.compacted.md`, still losing nothing.
- Alternative: one file per step. Rejected by the README today ("a handful of files per task,
  not thirty") — only pick it with an argument.
- Either way: new store version, a migration in `src/migrate.ts` that is idempotent, detected by
  fingerprint, never destructive, and classed as "moves/rewrites data" (explicit `dolly migrate`,
  never auto-applied). Must migrate a copy of this repo's own `.dolly/` (32 tasks, includes
  compacted and legacy-shaped tasks) with byte-identical step bodies; test that.
- Everything that reads steps (recall, why, related, compact, dream, reindex dedup by turn uuid,
  render/context, backlinks) reads the new source.
- A test must do the real thing: two clones, both log steps with detail + rollup on one task,
  `git merge`, assert every body intact and attributed.

### 1.2 Whole-section events lose data on merge (ran)
`src/core/log.ts:207-215` (append detection fails while Log is the `_no steps yet_` placeholder),
`:152-158` (fold replaces the section), `src/core/md.ts:233-235`. The first Log write on every
task is a `sec.Log` replace; when both sides make their first write offline, one side's lines
vanish from the rendered task (steps count stays right). Same for criteria
(`src/core/task.ts:732-747`): alice ticks #1, bob ticks #2, after merge #1 is unticked while the
log says it was checked. `body` fallback events (`log.ts:199-200`, `task.ts:90-95`) and
`reindex --rebuild` (`src/reindex.ts:296`) wipe earlier log lines from the other branch.
Fix direction: Log lines and criteria changes become line-level/keyed ops (append line; tick
criterion N / by text; add/remove criterion) so concurrent ones commute; `body`/`sec` replace is
the last resort and must not erase `log` ops.

### 1.3 A torn last line swallows the next successful write (ran)
`src/core/log.ts:90-92` blind append; `src/core/task.ts:96-100` never checks the event landed.
After a crash mid-append the next `dolly step` appends onto the torn line with no newline,
prints success, and is unparseable → lost. Fix: ensure the file ends in `\n` before appending
(prepend one if not), verify after write. Same check for any other append-only file.

### 1.4 The lock is not exclusive (ran)
`src/core/lock.ts:84-92`: re-read + `rmSync` is not atomic; with a dead-pid lock and 12
contenders, 2 of 40 rounds had two writers inside. `:25,79,99-112`: no heartbeat, release does
not check ownership — a holder past 120s is stolen from while alive and then deletes the thief's
lock. No SIGINT/SIGTERM handler, so Ctrl-C leaves the lock. Long holds are reachable
(`--detail -` reads stdin under the lock, `src/cli.ts:344-349`; `reindex --apply`).
Fix: lock content = pid + nonce (+ host); steal by rename to a unique name; release only if the
content is ours; refresh mtime during long holds; release on signals. Plausible, by reading
(`lock.ts:30-39,67`): pid liveness is per host/pid-namespace (devcontainer bind mount, NFS steals
a live lock at once); filesystems without hard links make `linkSync` throw non-EEXIST and every
write fails — fall back to O_EXCL create.

### 1.5 One malformed line breaks every command (ran) — fault isolation
`src/core/log.ts:78` (only `at` validated), `:133-140`, `src/core/store.ts:588-595`.
`{"v":1,"at":"…","by":"x","base":{}}` appended to one task's log makes board, step on another
task and context all throw `Cannot read properties of undefined (reading 'collaborators')`;
`dolly mcp` dies at startup; `hook session-start` exits 0 with EMPTY output so context injection
silently disappears. Fix: validate event shape (and meta fields: id `^[0-9a-z]{8}$` or legacy
number, status in config, strings are strings, arrays are arrays) on read; a bad event is
skipped and reported; a task that cannot be folded is reported and skipped (board shows it as
broken), never fatal for the rest of the store. "Earliest base wins" lets any early-dated base
line hijack a task — define and test the rule. An orphan `&lt;!-- dolly:header -->` start
(`src/core/md.ts:279-283`) takes the same throw path.

### 1.6 Losing the base line double-applies history (ran, hand truncation)
`src/core/task.ts:82-84`, `src/core/log.ts:85-87`. With line 1 gone, the next write appends a new
base from task.md and all old events replay on top: `steps: 7` instead of 4.

### 1.7 Clock skew poisons ordering (ran)
`src/core/task.ts:81`, `src/core/log.ts:85-86,164`. One event stamped 2 days ahead clamps every
later local write to that `at`, freezes `updated` in the future (breaks staleness/"current"), and
a teammate's genuinely later `status done` sorts before it and loses. Fix direction: a logical
counter per event (lamport: max seen + 1) used for ordering, wall clock for display only; reject
or cap `at` far in the future.

### 1.8 Pre-v8 work on an unmerged branch is silently discarded after merge (ran, simulated)
`src/migrate.ts:320-323,366-369`, `src/core/store.ts:777-780`. Alice's branch auto-migrates to
v8; bob's branch still has v7 and adds two steps to task.md; merge has no conflict (task.md is
union); the next command re-renders task.md from the log and bob's steps are gone. Detect
task.md content the log does not account for and import or at least refuse/report instead of
overwriting. The new step-storage migration must not repeat this for steps.md.

### 1.9 spec.md is not mergeable and spec_version sums (ran)
`src/core/task.ts:358-372`, `src/core/log.ts:151`. Both sides `dolly spec --full` offline →
CONFLICT in spec.md (arguably right), but the counter becomes v3 while files say v2, and dolly
reads a spec.md containing conflict markers without complaint and would archive them into
history. At minimum: detect conflict markers and refuse to bump; make the version max+1, not a
sum. Decide whether spec versions should also become events.

### 1.10 Crash windows and durability (read)
`addStep` writes steps.md before the log event (`task.ts:455` then `463`) → orphan block;
`updateSpec` writes spec.md before the event (`:372` then `:394`) → second "v2"; `retitle` saves
the title before the destination-exists check (`:646-651`); retitle builds the destination path
from unvalidated `meta.id` (`:650`) so `../` in an id moves the directory outside the store.
No fsync anywhere (`src/core/fsx.ts:54-60`, `log.ts:91`).

### 1.11 Small (ran)
- `src/core/md.ts:207-209` demotes `## ` inside fenced code blocks (`## build` in a ```sh block
  is stored as `### build`). Skip fenced code.
- A title containing `&lt;!-- dolly:header -->` drops the rest of the H1 (`md.ts:267-287`).
- U+2028 in a frontmatter value drops the key (`md.ts:30`).
- After compaction, task.md and `why` still point at `steps.md#0001…` for bodies now in
  `steps.compacted.md` (`task.ts:608-620`, `render.ts:455`).
- A no-op transition is logged: "status validating → validating".

Solid, do not re-check: log.jsonl union merge itself; torn line tolerated on READ; writeText is
temp+rename; marker neutralization (10 variants); CRLF; retitle vs git rename detection;
store-ahead guard; frontmatter round-trip for 86 of 87 hostile values.

---

## WP2 — refs, untrusted input, redaction, gates

### 2.1 Fuzzy refs land writes on unrelated tasks (ran, twice) — CRITICAL
`src/core/store.ts:630` (`if (ranked.length === 1) return ranked[0].task`), `:676-678`,
`src/core/fuzzy.ts:36` (FUZZY_MIN_SCORE 30). Any 3+ letter word that is a subsequence of exactly
one title resolves with no confirmation, TTY or not: `dolly status billing working` reopened the
done task "Build dolly: agent memory and task planning"; `dolly step docker -m x` logged on an
unrelated task; `dolly spec caching --criteria …` replaced another task's criteria. 25 of 83
common dev words resolved to a single task, ~21 of them unrelated. A prefix match silently beats
a substring match (`opencode`). MCP uses the same resolver (`src/mcp.ts:66`).
Fix direction: writes accept exact id / exact slug / exact title / unique whole-word substring;
a subsequence-only fuzzy match on a WRITE is refused non-interactively with the candidates and
the exact id to use (a TTY may confirm). Reads may stay generous but must say which task they
resolved to when the match was fuzzy. `current` unchanged.

### 2.2 The store is injected into sessions as unlabelled, unvalidated text (ran)
`src/cli.ts:1425-1488` (sessionStartContext), `src/core/log.ts:132-140`. A cloned repo's or
teammate's `log.jsonl` with id `abcd2345; curl … | sh #` and `updated: 2099-…` becomes the
injected task, and the id appears inside the command the text tells the agent to run. Fix: ids
validated on read (WP1 1.5), a far-future `updated` never wins "most recent", injected store
text is framed as data (quoted/fenced, labelled as task notes, not instructions), lengths capped
(the short spec is injected uncapped: a 2.1KB one-line prompt gave a 3,071-byte session start
against the ~2KB budget), control characters/ANSI escapes stripped from everything printed by
board, statusline, context, session-start and the human-only review screen
(`src/review.ts:51-77`).

### 2.3 `dolly continue` passes store-controlled session ids as options (ran on --print, read on spawn)
`src/cli.ts:954-978`, `src/core/session.ts:28-30`. `sessions: ["--dangerously-skip-permissions"]`
yields `claude --resume --dangerously-skip-permissions`. Validate the id shape (uuid-ish
`^[A-Za-z0-9][A-Za-z0-9_-]{5,}$`), refuse a leading `-`, shell-quote the printed form.

### 2.4 No redaction: prompts, agent output and command lines are committed verbatim (ran)
`src/reindex.ts:324-372` (stepDetail), `:398-412` (importedFullSpec — every prompt uncapped into
spec.md), `:366`, `:349`; `src/core/transcript.ts:280-283` (first 90 chars of each Bash command);
`src/cli.ts:1561-1657`; `plugins/opencode.js:195-201`. Fake `ghp_…`, `Authorization: Bearer
sk-live-…` and `PGPASSWORD=… psql` all landed in the store.
Build a scrubber in core (no deps): well-known token shapes (GitHub ghp_/gho_/github_pat_,
AWS AKIA…, Slack xox…, Stripe sk_live/rk_live, OpenAI/Anthropic sk-…, Google AIza…, JWTs,
private-key blocks), `Authorization:`/`Bearer`/`--password`/`-p`-style values, `KEY=value` env
assignments whose name looks secret (PASSWORD|SECRET|TOKEN|KEY|PASSWD|CREDENTIAL), URLs with
userinfo, plus a conservative high-entropy fallback. Replace with `[redacted:<kind>]`. Apply it
on EVERY machine-derived write (auto-log, reindex import, opencode/pi mirror, dream material
prompts) and also on agent-supplied `-m`/`--detail` (same patterns; on by default,
`redact: false` in local.json to turn off). Home-directory absolute paths: the store already
holds a teammate's `/home/skyent/…/src/install.ts` — normalise recorded paths to repo-relative
and replace `$HOME` prefixes in prose with `~`. Also: `--private` on `dolly step` (body goes to
the gitignored `.local/` instead of the committed file, log line says a private note exists),
and `dolly doctor` (WP4) scans the committed store with the same scrubber.
Amplifier: `reindex.includeThinking` and `autoLogOnlyWhenWorking` live in the committed
`config.json`, so a teammate or hostile repo turns thinking capture on for everyone. Make
capture-widening switches local-only (local.json); a shared value may only narrow.
Privacy downgrade (read): a `.dolly/` appearing in the repo silently overrides a user's recorded
private store (`src/core/store.ts:404-430`) and the conflict warning is never printed on the
hook path (`src/cli.ts:1967-1978`). At least never auto-log into a store the user did not
choose until they confirm once.

### 2.5 `reindex --rebuild` deletes hand-written notes (ran)
`src/reindex.ts:282-290`: `dropImported` matches `e.text.includes("session <id>")`, so a
hand-written note citing the session id is removed with no copy anywhere. Match only blocks
whose recorded `source:` field says imported.

### 2.6 The plan gate passes on junk (ran)
`src/core/plan.ts:89-105` (isBlank), `:124` (isNone with /m), `src/core/md.ts:153` (TBD_LINE).
`plan check` says complete and `finalize` succeeds without `--force` with every section set to
`.`, Scope with `- _TBD_` under Out, the criterion `- [ ] -`, and Open Questions holding an
unchecked question plus a stray `n/a` line (any line equal to none/n/a voids the whole check).
Also passing by reading: `TBD.`, `N/A`, `- []`, one real line next to remaining `_TBD_`.
Finalize logs no `status planning → todo` line (`plan.ts:163-174`).
Fix: any remaining `_TBD_`/TBD token blocks; a minimum of real words per section; criteria must
be real checkbox items; an unchecked Open Question always blocks unless the WHOLE section is
exactly none/n/a.

### 2.7 `spec --criteria` replaces the list with no guard (ran) — already a recorded Lesson
`src/core/task.ts:376-382`, `src/cli.ts:660-682`, `src/core/render.ts:224`. One flag turned 5
criteria into 1, reset ticks, log says only "criteria updated.". Add `--add-criteria` (append,
keep ticks), keep ticks for criteria whose text is unchanged, and when a replace would DROP
criteria require `--replace-criteria` (or print what would be dropped and refuse). Log which
were added/removed.

### 2.8 The human gate only knows Claude Code (plausible)
`src/core/tty.ts:22-31` used by guardDone (`src/cli.ts:317-325`), review, init, update notice.
Any agent whose shell tool allocates a PTY passes as human. Extend the agent detection to the
env markers of the other supported harnesses you can verify (codex, cursor, gemini, opencode,
pi, zcode…) and a generic `DOLLY_AGENT=1`; document what could not be verified.

### 2.9 Slash commands and arg parsing (ran)
- `commands/spec.md:5,9,14`: hint `[ref] <what changed>` but the body uses `$1` —
  `/dolly:spec add rate limiting` resolves "add" as a ref. `commands/step.md`, `validate.md`:
  `$ARGUMENTS` goes to `dolly context` as a multi-word ref, then to `dolly step`/`status` where
  only the first word is the ref (`dolly status real task one validating` → unknown status
  "task"; `dolly step real task one -m …` resolved on "real" alone). Unquoted `!` lines break on
  apostrophes/`&`/`;`.
- `dolly new add -v flag support` prints the version and creates nothing: global switches must
  only count before the command.
- `-m -` logs a literal `-`: `-m`, `--note`, `--reason`, `--title`, `-q`, `-a` do not go through
  `textFrom` although `src/cli.ts:171` says every text flag takes `-`.

Solid: no shell interpolation anywhere (execFile/spawn with argv); ambiguous refs error
non-interactively; `DOLLY_DIR`/linked-store resolution cannot be redirected by a repo.

---

## WP3 — performance, cache, hooks, auto-log

### 3.1 Every command is O(all tasks) (ran, three independent measurements)
On this repo's tasks replicated: board/context/recall/statusline/`hook session-start`/`hook stop`
≈ 1.2–1.6 s at 1k tasks, 6–10 s at 5k. `hook stop` runs every agent turn and statusline every
render. Profile (5k): readFileUtf8 3.3 s, then readdir/stat/readEvents/fold.
- `src/cli.ts:240-268`, `src/migrate.ts:508-515,540-575` (detectors at 188-194, 205-210,
  252-254, 313-331): the migration detect chain runs FOUR times per command and re-reads each
  log.jsonl 17 times, task.md 8 times, spec/steps/plan 4 times (~37,000 reads, 190 MB at 1k
  tasks). It runs before the lock and on read-only commands, yet writes (task.md re-renders,
  base events, version stamp), dirtying the worktree on `board`.
- "Never indexed, never cached" → relax it: a gitignored cache under `.dolly/.local/` (e.g.
  `cache/tasks.json`), keyed per task by log.jsonl (and the other source files') mtime+size,
  holding the folded meta and whatever board/current/session-start/statusline need. Markdown/
  jsonl stays the only source of truth: the cache is derived, safe to delete, rebuilt on any
  mismatch, versioned (bump → discard), never committed, written atomically, and a corrupt
  cache is ignored. Migration detection gated on the version stamp plus one cheap drift check,
  with one shared loaded task list per process. Commands that need one task must not fold all.
  Target: board/statusline/hooks under ~150 ms at 1k tasks and ~400 ms at 5k on a warm cache;
  add a perf regression test with a generous bound (it must not be flaky). Recall/why may keep
  reading text, but should not re-fold tasks.
- Update the brief wording you would change ("Derived per query, never indexed or cached") —
  report it, do not edit the store.

### 3.2 recall silently returns "0 matches" on a very large store (ran)
`src/core/recall.ts:656` `units.push(...storeUnits(s))` overflows the call stack at ~5k tasks /
145 MB; the catch files the store under `skipped`, and text output says "nothing in the store
mentions that" (skipped is only printed with `--all-projects`). Replace every spread-push of an
unbounded array (also `:398,:406` and the similar ones in dream.ts) with a loop; a skipped store
is always reported in text mode and makes the exit code non-zero when it is the only store.
Transcript parsing reads the whole file; a file past V8's string limit comes back empty through
`readTextOr` and imports nothing silently — stream by line or report.

### 3.3 A hook can block the host for 4 s per call (ran)
`src/core/identity.ts:18-29,61-70`: `gh api user` (4 s timeout, no negative cache) is reached via
`store.user` from session-start (`src/cli.ts:1450`), statusline (`:1742`) and addStep. With a
hanging `gh`, `hook session-start` took 4250 ms and statusline 4116 ms on every invocation; an
unauthenticated `gh` adds ~40 ms per call forever. Hooks and statusline must never spawn `gh`
(cached/pinned identity or the git fallback only); negative-cache failures; refresh only from a
human-run command. No git call in `src/core/git.ts:6-16` has a timeout — add one, and
`GIT_TERMINAL_PROMPT=0`.

### 3.4 Auto-log misses most real turns (ran)
`src/core/transcript.ts:230` (FILE_TOOLS = Write/Edit only), `:440-443` (sidechains skipped),
`:502-505`; `src/cli.ts:1646` (`onlyWithFiles: true`). A turn that edits through Bash (`git mv`,
`sed -i`, heredoc, codegen) or a subagent is never auto-logged and nothing says so; in this
repo's own 5 transcripts 25 of 32 turns had no file-tool edit and 14 of those ran mutating Bash.
Fix direction: decide "did this turn change the project" from git (snapshot of
`git status --porcelain` + HEAD at the previous turn end vs now, kept in `.local/`), with the
tool-based detector as fallback outside git; count subagent edits. File paths are taken relative
to the transcript's `cwd`, not the repo root (`transcript.ts:237-246,338-346,415-416`): a session
started in `packages/app` records `src/z.ts`, and an edit to the root README is dropped as
outside the project — canonicalise to repo-relative. A renamed tool/field degrades to
`files: none` which this floor turns into no steps at all, silently — warn once.

### 3.5 Auto-log cannot fire on pi or opencode; MCP has no reliable session id (ran)
`src/cli.ts:1529-1530` (gate: `sessionTask(tasks, session)`), `src/core/task.ts:115-121,670`,
`src/core/session.ts:13-20`. Attach only happens when the CLI sees `DOLLY_SESSION_ID`,
`CLAUDE_CODE_SESSION_ID` or `CLAUDE_SESSION_ID`; nothing shipped sets `DOLLY_SESSION_ID` (the
planning answer in `.dolly/tasks/jrtt5pfd-…/context/plan.md:94` said the pi extension would).
`dolly status pi working` with no session env then a valid `hook stop --from-stdin` payload left
0 steps. Fix: the hook payload's session id attaches when this store has exactly one task the
same user moved to working since the session began (or record the harness session at
session-start in `.local/` and attach on the first write from the same cwd/ppid chain) — pick a
rule that cannot land on the wrong task, test it; and export `DOLLY_SESSION_ID` wherever the
harness lets a plugin set tool env. The long-lived MCP server inherits a stale session env.

### 3.6 opencode plugin taxes every request and mirrors before checking for a store (ran/read)
`plugins/opencode.js:82-89,195-201`: `finishTurn` appends prompts/assistant text/commands to
`~/.local/share/opencode/dolly/<cwd>/<sid>.jsonl` BEFORE checking for a store, never pruned,
never redacted (use the WP2 scrubber via the CLI, or do not mirror without a store). `context()`
caches only non-empty text, so in a repo with no store every model request spawns
`dolly hook session-start` (~60–95 ms). Cache the negative result per session/cwd. Keep
`plugins/opencode.js` and `.opencode/plugins/dolly.js` identical.

---

## WP4 — install, uninstall, doctor, MCP

### 4.1 Install safety (ran)
- `src/core/fsx.ts:54-60` (writeText: temp + rename, mode not preserved) reached from
  mergeMcpJson/tomlBlock/mergeHooks/editJson: `~/.claude.json` and `~/.codex/config.toml`
  created 0600 come back 0644 after `dolly install claude codex --global --mcp`. Preserve the
  existing mode (and owner where possible); new files under a home config dir default to 0600.
- `src/install.ts:220-260` (syncTree/pruneDir), `:97-110` (installCommandFiles): install removed
  user files `.claude/skills/dolly/references/team-notes.md`,
  `.claude/skills/dolly-planning/checklist.md`, `.claude/commands/dolly/mine.md` with no backup,
  and prunes any user-authored `dolly-*.md` in shared command dirs. Track what dolly wrote in a
  manifest (per target, with content hashes); prune only manifest entries; a manifest file the
  user edited is backed up before being overwritten; unknown files are left and reported.
- `src/install.ts:419-441`: the Codex `config.toml` edit is a string splice — an existing
  `[mcp_servers."dolly"]` (quoted key) or inline `mcp_servers = { … }` is not detected and a
  second table is appended (invalid TOML → Codex rejects the whole config). A `# dolly:start`
  with its end marker deleted is treated as up to date. Detect the other spellings, never
  produce a duplicate table, and skip with instructions when unsure.
- `Makefile:24` runs `npm uninstall -g dolly` — the unrelated unscoped package; it is
  `@dlrm/dolly`.
- A committed `install.scope: "global"` (`src/cli.ts:422-431`) makes a bare `dolly install` or
  `dolly init --yes` write to `~/.claude` — a repo must not steer writes into the user's home:
  scope "global" is honoured only from local.json or an explicit flag.
- `src/core/update.ts:166-180,196-205`: for an npm install, the registry-miss fallback runs
  `git ls-remote origin` from the global node_modules, which walks up into whatever repo
  encloses it (`~/.nvm`, `/opt/homebrew`) and can report a bogus "dolly 5.x is available".
  Only use the git fallback when PKG_ROOT itself is a git checkout root.

### 4.2 `dolly uninstall` (new)
Reverses install per target using the manifest: removes instruction blocks (marker-delimited),
skills/commands/plugins/extensions dolly wrote, MCP entries, hooks in settings.json, the zcode
marketplace dir, the pi extension; `--global`/`--local`, `--dry-run`, per-agent or all; never
touches `.dolly/` task memory unless `--purge-store` (which needs an explicit confirmation flag
and refuses inside an agent); prints what is left (e.g. the npm package itself). Idempotent.

### 4.3 `dolly doctor` (new)
Read-only by default, `--json`, non-zero exit on problems, `--fix` for the safe repairs only.
Checks: store version vs binary; every task folds (malformed events, missing base, duplicate
ids, id/dir mismatch); torn last lines; step storage consistent (orphan/duplicate blocks,
rendering drift, merge-conflict markers in spec.md or anywhere in the store); stale or foreign
lock; cache sanity; `.gitattributes`/`.gitignore` of the store present and correct; local.json
not committed; secrets and absolute home paths in the committed store (the WP2 scrubber);
identity pinned and aliases; installed instructions per detected agent out of date vs this
binary (the user's `~/.claude/CLAUDE.md` block still teaches the removed
`dolly related --files`, and a removed `dolly:memo` command is still installed) — `dolly update`
should either re-run install for the targets already installed or end by telling the user that
doctor found stale instructions; hooks registered twice (plugin + settings); PATH `dolly`
resolves to this binary. Stamp the instruction block with the dolly version so staleness is
detectable.

### 4.4 MCP (ran unless noted)
- Roots support: the store is resolved from the server's cwd (`src/mcp.ts:69-73`); a client that
  launches the server from `$HOME` gets a store silently created under `~/.dolly/projects/…` by
  `dolly_task_new`. Declare/consume `roots` (request `roots/list` when the client advertises the
  capability, handle `notifications/roots/list_changed`), resolve the store from the first root
  that has or should have one, accept an optional `project` argument per tool call as an explicit
  override, and never create a store implicitly from an MCP write when no root/cwd looks like a
  project — refuse with the reason.
- `dolly_board` reported one active task while `dolly_context` (default ref) returned another:
  `src/mcp.ts:101` omits the session and user that `src/core/store.ts:609` uses.
- `src/mcp.ts:126,464` tell the model to call `dolly_plan_start` / `dolly_plan_finalize`, which
  do not exist (the tool is `dolly_plan` with an action).
- Negotiates `2025-03-26` but rejects a JSON-RPC batch with -32600; a response-shaped message
  gets `method not found: undefined`. Negotiate properly against the client's version and
  support or correctly refuse batches for that revision.
- `.claude-plugin/plugin.json:8-13` registers MCP unconditionally while README:110 and
  `DEFAULT_CONFIG.install.mcp=false` call it opt-in — make them agree.

Solid: JSON edits skip unparseable/JSONC files; re-running install is idempotent; settings hooks
are guarded with `command -v dolly`; self-update runs only fixed commands.

---

## WP5 — retrieval quality: recall, why, context, dream

Lower severity than WP1–WP4; fix what is cheap and safe, list the rest as deferred with a reason.
- Stemmer splits a verb from its inflections (`src/core/recall.ts:109-119`): merge vs merged→merg,
  migrate/migrat, cache/cach, store/stor, parse/pars — log lines are past tense, queries base form.
- Typo correction rewrites valid words absent from the corpus (`recall.ts:537-560`): jest→test,
  lint→line, rust→must, yarn→warn, pnpm→npm, port→part. Only correct when confident (not a
  common dictionary/tech word, distance relative to length, the correction is not far more
  frequent by accident); say "no matches for X; did you mean Y?" instead of silently searching Y
  when unsure.
- ~1/4 of top slots are bare `# <title>` lines (`recall.ts:289-294,440-446,504,675`).
- Tokenisation lowercases before splitting (`recall.ts:97-98,133`): `save task` never finds
  `saveTask`; a CJK run is one token; Cyrillic inflections match only through the typo corrector.
- `--kind decision` reads headings only (`recall.ts:201,228`): `recall rejected --kind decision`
  returns 0 of 17. `--since` compares strings across stamp formats (`recall.ts:618`): a `2026-W02`
  week dream passes `--since 30d` in December; recall accepts d/w/m, dream accepts h/d/w.
- Recorded file paths are not canonical and there is no rename tracking
  (`src/core/task.ts:471-484`, `recall.ts:742`): `cd src && dolly why core/lock.ts` → 0;
  `SRC/…`, `src/../src/…`, symlinked absolute paths → 0; `dolly step --files a.ts` from a
  subdirectory records `a.ts`; after `git mv a.ts b.ts`, `why b.ts` shows touched=0 (follow
  renames via `git log --follow --name-status`); 31 of 147 recorded paths no longer exist.
- Hub threshold (`src/core/related.ts:105,124`): at 32 tasks 17 of 147 files count as hubs.
- `context` has no overall budget (`src/core/render.ts:162,198-200`, `src/core/project.ts:169-180`):
  default output 17–35 KB on the largest tasks; the Invariants section is cut top-down so the
  NEWEST bullets (including the log.jsonl/saveTask one) are always the ones dropped.
- Dream (`src/core/dream.ts`): the 40 KB cap is not a cap and drops the best material first
  (`:272-285,224-245,339-349` — 57 KB with 240 prompt lines and none of 6 hand-written notes;
  newest notes dropped first; counted in chars); Lessons extraction truncates wrapped bullets,
  misses an H1 `# Lessons`, dedupes exact matches only (`:135-150,444,449-468`,
  `src/core/project.ts:146-166`) and the brief's Lessons grow without bound; `--through` accepts
  a future stamp which then blocks every later dream (`:412-435`); block header pairs a local
  date with a UTC time.
- Auto-step quality: carried clarification prompts are prepended then clipped at 1500 chars so
  the real request can vanish (`src/reindex.ts:91-99,366`); `proseOf` drops lines starting with
  `*` or a digit, so "**Done.** Fixed…" loses to a lead-in (`src/core/transcript.ts:327-336`).
- Identity: `@nick.delirium` and `@nick-delirium` are the same person on the board — add
  `aliases` (shared config: canonical → [aliases]) folded at read time, never rewriting history.

Solid: compaction byte-for-byte move; commit→task mapping; ISO week math; recall output cap.

---

## WP6 — dolly pr, CI, docs

- `dolly pr [ref] [--json]`: render a task as a PR description from the store only (no network,
  no model): title, short spec, criteria with ticks, the outcome log (steps, spec changes —
  not auto-log noise), files touched, validation note, links to the task files. Optional
  `--create` shelling to `gh pr create --body-file` ONLY on an explicit flag, never from a hook.
  A `prepare-commit-msg`/`commit-msg` hook installer (`dolly install git-hooks`, opt-in, removed
  by uninstall) that adds the `Dolly-Task: <id>` trailer for the session's/current task.
- CI: `.github/workflows/ci.yml` — npm ci, build, test on Node 18/20/22/24, ubuntu + macos;
  plus `npm pack` and a smoke install of the tarball. A test that guards the three copies
  (`skills/` ↔ `.claude/skills/` ↔ `.opencode/skills/`, `commands/` ↔ installed copies,
  `plugins/opencode.js` ↔ `.opencode/plugins/dolly.js`) and that README's MCP tool list and
  counts match the server (today: README:110 says 15 tools, the server has 13; README:685 lists
  `dolly_task_show` and `dolly_related`, which do not exist, and omits `dolly_why`,
  `dolly_dream`; README:70,698 say "87 tests"; README:111 overstates what SessionStart injects;
  `src/core/selfupdate.ts:7-9` says nothing runs from a hook).
- README: document everything WP0–WP5 changed (new store version and migration, step storage,
  refs on writes, redaction and `--private`, cache, doctor, uninstall, MCP roots, dolly pr,
  security model: "the store is untrusted input"). Add CHANGELOG.md and SECURITY.md.
- Version: leave `package.json`/`plugin.json` version alone unless a test requires otherwise;
  report what the release should be called.
<!-- /dolly:spec-current -->

---

## Superseded versions

<!-- dolly:spec-history -->
_none — v1 is the first spec_
<!-- /dolly:spec-history -->
