<!-- dolly project brief · repo-level knowledge, maintained by agents -->
# Project brief — dollie

> What is true about this codebase. Task-independent.
> Agents: read this before planning. Correct it when you find it wrong —
> a stale brief is worse than none.

## Overview

dolly is a CLI that gives coding agents task memory: a board, an append-only step log, versioned specs, and a planning gate — all plain markdown under `.dolly/`, committed with the code.

Two audiences read every output: a human skimming a PR diff, and an agent rehydrating after a context reset. When they conflict, the agent wins on `context/*` and the human wins on `task.md`.

Must not stop being true: the store is human-readable markdown, and dolly never needs a network or a model to work.

## Architecture

- `src/core/` — the model. `store.ts` locates `.dolly/`, resolves refs and loads tasks; `task.ts` owns every write to a task (frontmatter, sections, log lines, spec versions, step records); `md.ts` is the frontmatter + section + marker-block toolkit everything parses through.
- `src/cli.ts` — the bin entry (`dist/cli.js`): `FLAGS` (the one flag registry), `writesStore`, and the order every run goes through — `hook`/`statusline` first inside `runInHost`, then version gate + auto-migration, store-conflict warning, update notice, write lock — then dispatch. It runs `main()` on load, so nothing imports it.
- `src/commands/` — the commands by area: `tasks` (board/context/new/step/spec/status/review), `plan`, `recall` (recall/why), `curate` (project/compact/dream), `conversation` (reindex/continue), `setup` (init/install/uninstall), `maintenance` (config/whoami/projects/migrate/update), `doctor`, `pr`, `hooks` (session-start/stop/commit-msg, auto-log, statusline), `help` (HELP + guide); `shared` holds fail/jsonOut/openStore/textFrom/refArg/resolveRef/taskJson/guardDone/warnOverlap. Thin: they format, `core/` decides.
- `src/core/log.ts` — `log.jsonl`: event types (v1; v2 since store v9), `readEventsReport` (validated; the first base line in the file wins; logical clock `c` orders, v1 events ranked by `at`; same-clock events order by trusted `at`, then the raw line, never file position), `fold` (log/crit/spec ops, a v2 replace keeps appended lines, `updated` ignores future stamps, step refs resolved), `diffEvent`, rendering. `task.ts` writes through it; `store.readTaskDir` reads through it.
- `src/core/steplog.ts` — `context/steps.jsonl`, the step record (head/step/rollup/moved/drop), its view and its renderings `steps.md` / `steps.compacted.md`; the strict block parser the v10 migration and drift import use.
- `src/core/renderings.ts` + `src/core/recover.ts` — keep task.md and the steps renderings in line with their records: re-render what lags, import whole entries/blocks a merge brought in, hold and report anything else; `recover.ts` resolves a held steps rendering from the merge's parents in git.
- `src/core/validate.ts` + `src/core/problems.ts` — shape checks on everything read back; `storeProblems` lists what reads skipped, for `doctor`.
- `src/core/redact.ts` — secret and home-path scrubbing for every store write (`forStore`), plus the read-only `findSecrets`/`storeTextProblems` doctor scans with.
- `src/core/taskcache.ts` — disposable per-machine cache of what is derived from each task (`.dolly/.local/cache/`). Anything computed per task across the whole store goes through `derived()`, never a new full scan.
- `src/core/run.ts` — the per-command memo, and the hook budget (`runInHost`).
- `src/core/lock.ts` — `.local/write.lock`: nonce + host, serialised steals, `assertLocksHeld`.
- `src/mcp.ts` — MCP stdio server, hand-rolled JSON-RPC, exposing the task-memory core of the CLI. Store per call: `DOLLY_DIR` → `project` arg → client roots → cwd; protocol 2024-11-05…2025-11-25, batches only in 2025-03-26. Deliberately absent: setup/init (prompting a JSON-RPC stream is a hang), continue (spawns a TUI), pr and the maintenance commands. Arguments are validated against each tool's own inputSchema; notifications are never answered.
- `src/prompt.ts` + `src/wizard.ts` — the interactive setup screen. `prompt.ts` is four hand-rolled prompt types over an injectable `Term` (arrow-key raw mode, and a numbered fallback that is a first-class path, not a degraded one); `wizard.ts` is the question flow and applies the answers through `core/` and `install.ts`. Both live outside `core/` because they print.
- `src/core/tty.ts` — the single "is a human watching?" predicate and the agent-env markers (`AGENT_ENV`, `DOLLY_AGENT=1`). Shared by the update notice, the wizard and the human gate so they can never disagree; the environment is injected, never read off `process.env`, so it is testable from inside an agent.
- `src/reindex.ts` + `src/core/transcript.ts` — reads Claude Code session transcripts to adopt a conversation already in flight; everything parsed is scrubbed before it is clipped.
- `src/core/project.ts` + `src/core/related.ts` — repo-level brief, and cross-task links derived from the files each step recorded.
- `src/migrate.ts` — upgrades older stores in place. Every storage change needs a migration here. v9 is lossless and automatic (stamp + `.gitattributes`); v10 is explicit (`dolly migrate`: steps into `steps.jsonl`).
- `src/install.ts` — the 10 agent targets plus the opt-in `git-hooks` target (`optIn: true`: never detected, never on the setup screen; a commit-msg hook adding `Dolly-Task: <id>`) write only through a `Footprint` (`src/footprint.ts`): files dolly owns, the stamped instruction block, JSON keys and hook entries patched in place (`core/jsonedit.ts`), Codex's TOML marker block and git hook scripts (`core/tomledit.ts`, `# dolly:start`/`# dolly:end`). Every write keeps the file mode, backs up bytes dolly cannot prove it wrote, and is recorded in `~/.dolly/install/manifest.json` (`core/manifest.ts`). `survey()` feeds `dolly doctor` (`src/doctor.ts`) and `dolly uninstall` (`src/uninstall.ts`). Resolves the user's home per call, never at module load.
- `src/core/pr.ts` + `src/commands/pr.ts` — `dolly pr`: a task as a PR description from the store only; core builds and scrubs it, the command prints it or (`--create`) runs `gh pr create --body-file` from an argv array.
- `src/core/home.ts` — `dollyHome()`: the one resolver for ~/.dolly (DOLLY_HOME overrides), used by the store index, identity cache, update cache and install manifest.
- `src/core/recall.ts` — full-text recall: corpus of units (sections, log entries, step blocks, Q&A pairs, memos, digests, compacted steps), hand-rolled BM25 over light stems (final -e and -tion/-sion folded), camelCase/CJK/Cyrillic tokenising; a typo is rewritten only when confident, otherwise suggested; `--kind decision` reads headings, their parents and labelled lines; `--since` compares instants (`time.stampMs`). `why` canonicalises typed paths (`task.typedFile`) and follows git renames (`git.fileHistory`). No text index: every query reads the markdown as it is; per-task derived facts (meta, files, outcome, mentioned ids) come from the task cache.
- `src/core/compact.ts` — one long task's rollup: dolly prints material + rules, the agent writes the prose, `--save` appends a rollup record.
- `src/core/dream.ts` — dreams: material since the last dream (capped at 40 KB in bytes: events, then agent notes, then prompts, commits, auto-steps, newest first; a future `--through` is refused), append-only `dreams/YYYY-MM-DD.md` / `YYYY-Www.md`, and the ONLY automatic write to the brief: appending Lessons. Other brief edits are proposals a human applies.
- `src/review.ts` — the human-only `dolly review` walk; locks per action like the wizard.
- `skills/`, `commands/`, `.claude-plugin/` — agent-facing instructions, shipped in the npm package and doubling as the Claude Code plugin (which no longer registers the MCP server; `dolly install claude --global --mcp` does).

## Conventions

- Zero runtime dependencies. Adding one needs a real argument; the tool is small enough not to need any.
- Every command that produces data takes `--json`. Every text flag (incl. `-m/--note/--reason/--title/-q/-a`) takes `-` for stdin; one per command; stdin is read ONLY on an explicit `-`, before the lock. `-v/--version` count only before the command.
- Every CLI command declares its flags in `FLAGS` (cli.ts): switches vs value flags, unknown flags rejected. A new command also needs a HELP line (the README guard compares it), a dispatch case and a `writesStore` case if it writes; `doctor`/`uninstall` stay in `NO_AUTO`; help is capped at 29 commands (`tests/commands.test.mjs`).
- `core/` never prints. The CLI prints; core returns data or throws.
- Any JSON that is read, changed and written back (store config, local.json, index.json, every agent config install touches) goes through `readJsonForUpdate` — an unparseable file throws/skips, never gets replaced by a fallback. Plain `readJson` is for read-only values and caches. `writeText(…, {aside: true})` is for per-machine state nothing derived depends on.
- Prose on its way into the store goes through `forStore` (machine text always; agent text unless local.json `redact: false`), scrubbed before it is clipped. Store text printed to a terminal or a model goes through `printable()`; dolly's colors go on after.
- Typed paths go through `task.typedFile`; recorded paths are project-relative and posix-normalised.
- A default `dolly context` fits `CONTEXT_BUDGET` (20 KB); `-n N`/`--full` are whole. Every cut names what it left out and where it is whole. Brief sections clip newest bullets first (Invariants get 4 KB, others 1.5 KB), pointing at `dolly project <Section>`.
- Comments explain WHY, never what. Load-bearing subtleties get one; obvious code gets none.
- Agent-facing prose (skills, instructions, tool descriptions) is written in a compressed register — articles and filler dropped, every command, path and flag exact.
- Tests are `node --test` against `dist/`, so `npm test` builds first. Test names state the behaviour, not the function under test. Every CLI a test spawns gets a temp cwd/HOME or `DOLLY_DIR`. Store-shape fixtures live in `tests/fixtures/` (v8 logs rendered by 1.0).
- Node floor is 18 (`engines`; CI runs 20/22/24 on ubuntu and 22 on macos — 18 itself is not in the matrix): nothing newer in src or tests — e.g. `fileURLToPath(import.meta.url)`, not `import.meta.dirname`.
- Copies are asserted byte-identical (`tests/docs.test.mjs`): edit `skills/`, `commands/`, `plugins/opencode.js`, then copy to `.claude/skills/`, `.opencode/skills/`, `.claude/commands/dolly/`, `.opencode/commands/dolly-*.md`, `.opencode/plugins/dolly.js`. README's `## Commands` must match `dolly help` (commands and flags), its MCP tool names and counts must match `tools/list`, and it carries no test count.
- Context footprint is budgeted and asserted (`tests/footprint.test.mjs`): instruction block ≤2KB, skill descriptions ≤320 chars, MCP tool list <8KB (7,964 used — `project` on every tool), session-start small. The block holds essentials only; depth goes in the skill (`dolly guide` prints it for agents without skills). Anything injected per session or per pickup must not repeat what another injected part already says.

## Invariants

- **Markers are parsed, not decorative.** `<!-- dolly:step 0003-alice~k3x9 -->` and friends are matched by literal prefix in `md.ts`. A marker counts only on a line of its own. Rename or reformat one without a migration and step context silently disappears. An end marker pairs only with the start BEFORE it; a start with no end is refused (`setBlock` throws), never repaired by guessing.
- **Content is escaped on write.** `neutralizeMarkers()` runs on every block write and on spec.md bodies, and `demoteHeadings()` turns `## ` lines in user content into `### ` — sections end at the next `## `, so prose headings would otherwise truncate a section (known gap: `## ` inside a code fence is demoted too).
- **Frontmatter round-trips.** `emitScalar` escapes and `scalar` unescapes the same set; a value must read back identical after any number of saves.
- **Steps are append-only records.** Each step and rollup is one line of `context/steps.jsonl` (v10); `steps.md` / `steps.compacted.md` are renderings, never parsed back. Corrections are new entries; prose is never machine-edited. `dolly compact` appends a rollup naming the ids it covers, which then render into `steps.compacted.md` byte-for-byte; `reindex --rebuild` appends a `drop`. Step numbers come from `nextStepNumber` = max(counter, highest number ever recorded) + 1. Anything that must see every step reads `stepEntries(dir, { compacted: true })`.
- **Renderings are never parsed back, and never written over.** task.md renders from `log.jsonl`, the steps markdown from `steps.jsonl`. Every task write is `saveTask`: ONE v2 event = diff against the fold (base/set/add/inc/spec/lead/sec/log/crit/body), clock `c` = max seen + 1; `steps` summed, `spec_version` a max, `updated` the newest non-future `at`. A log with events but no base refuses writes. `.gitattributes` makes both logs, the renderings and dreams merge=union. A rendering holding text its record never held is imported (whole entries/blocks) or held and reported (`renderings.ts`) — never rendered over. A held steps rendering may be resolved only from git: the parents of the merge that wove it (`MERGE_HEAD`, else the newest 5 merges touching the file), strictly parsed, imported with the deterministic `importedRecord` lines, and only if that accounts for every line; never from hooks or the statusline.
- **The fold is a function of the event set**, not of file order: both directions of a merge render the same task.md. Criteria are keyed `crit` ops by exact text — `{text,nth,checked}` flips, `{drop,nth}` removes, `{add}` appends unless present; an op whose line is gone is a no-op. Genuine conflicts (title, status, short spec) are last-writer-wins.
- **Step ids carry author and a random suffix** since v10: `<!-- dolly:step 0013-alice~k3x9 -->`, refs `steps.md#0013-alice~k3x9`; v8 `0013-alice` and older `0013` keep resolving. Parse with `parseInt`. `13` resolves to yours (aliases folded), `0013-alice` to alice's; still ambiguous → refused with candidates (`compact.resolveStepId`).
- **The store is untrusted on read.** Every event, step record and folded meta is validated (`validate.ts`); a bad line is skipped and reported, an unreadable task is listed as broken (`loadTasksReport`), never fatal to the store or a hook. Session start quotes store text (`> `), ~2KB capped; ids and session ids are validated before they reach a command line.
- **Writes name their task.** `resolveMatch(ref,'write')` takes id / 4+ prefix / slug / exact title / a whole-word run only one title has; a guess throws `LooseRef`. Reads may guess and must say which task.
- **Never destructive by default.** Migrations move, never overwrite, and refuse to guess when two candidates exist. Install and uninstall replace or remove a file only when its bytes are provably dolly's (manifest hash, the ≤1.0 fingerprints in `core/shipped.ts`, or exactly what this dolly writes); anything else is backed up before an overwrite and never pruned. A shared file is restored to its exact pre-install bytes when nothing else changed.
- **A repo cannot steer writes into the home, or widen capture.** `install.scope: global` counts only from local.json or `--global`; `reindex.*` capture switches and `redact` may only be narrowed by the shared config. No auto-log into a store the user did not choose: `Store.init` records a project only without a conflicting private choice, or when `dolly init` chose.
- **Hooks never fail the host.** `dolly hook …` (session-start, stop, git's commit-msg) and the statusline run in `runInHost` before the version gate: exit 0 always — an unknown hook or flag included (`fail()` throws there) — at most ~3 s of waiting (stdin ≤0.5 s, each child ≤1 s, the lock ≤1 s), no network, never `gh`, every git call has a timeout and never walks the store. `hook commit-msg` and the statusline never migrate or write; a newer store makes `hook stop` a silent no-op.
- **Only `dolly update` and `dolly pr --create` reach out on the user's behalf.** `pr --create` needs an exact (write-mode) ref and `--yes` off a terminal; no hook or MCP tool calls `gh`. A PR body never includes `.local/private/` notes, renders `@handles` as code, and is scrubbed on the way out.
- **The task cache is disposable.** Keyed per task on size, mtime, ctime and inode of every file it derives from, plus the fold's time window and the dolly build; deleting it, garbling it, or racing another process changes no output; never trusted over the files; only written where `.local/` is gitignored; `DOLLY_NO_CACHE=1` turns it off.
- **Agents never set `done`.** `validating` is the handoff; a human closes the loop. The gate knows agents by `AGENT_ENV` markers and `DOLLY_AGENT=1`.
- **`~/.dolly` is dolly own home, never a project store** — otherwise every project under $HOME resolves to it. Everything under it resolves through `dollyHome()` (core/home.ts), so DOLLY_HOME isolates caches too. An MCP write never creates a store where nothing says there is a project ($HOME, /, a non-git cwd).
- **`doctor` and `uninstall` run on any store** (they skip the version gate and auto-migration); `doctor` is read-only without `--fix`, and `--fix` never touches a hand-edited block or a secret and never migrates.
- **Flag values are prose.** A value flag takes the next token whatever it looks like (`-m "- item"`, `-m "--force was wrong"`), unless it is exactly one of that command's own flags.
- **One writer per store.** Every write command (CLI via `writesStore`, MCP write tools, `hook stop`) holds `.local/write.lock` for its whole run, taken BEFORE it loads anything — so every load is fresh. Library functions do not lock; entry points do. The lock is exclusive: nonce + host; a live holder on this host is never stolen from; steals are serialised under `write.lock.steal`; appends check ownership first (`assertLocksHeld`). Taking the lock forgets the per-command memo.
- **Auto-log follows the conversation.** `hook stop` writes only to a task whose `sessions` contains the running session (`sessionTask`); `current` prefers that task, then your own. Any dolly write attaches the session. A turn counts as work when git saw the tree change since this conversation's previous turn and the turn used a tool that can write, or when the transcript names file edits (subagents included); files are project-relative. Without a session id in the environment, a conversation is attached only through its recorded harness process — never by guessing.
- **Aliases fold at read time.** `config.aliases` (shared, canonical → [handles]) is applied by readers via `identity.handlesOf`/`aliasMap`; nothing recorded is rewritten; one level deep.

## Glossary

- **task** — one feature or fix, at `.dolly/tasks/<id>-slug/`. The id is the stable handle; the slug follows the title.
- **step** — one major unit of work, two tiers: a one-line summary in `task.md` (from `log.jsonl`) and full handoff context in `context/steps.jsonl`, rendered to `context/steps.md`.
- **rendering** — markdown generated from a record (task.md ← log.jsonl; steps.md, steps.compacted.md ← steps.jsonl): never parsed back, re-rendered on drift, held when it holds text the record lacks.
- **logical clock (`c`)** — v2 event order: one past the highest clock the writer saw.
- **spec version** — bumped when the full spec changes; the old one moves to "Superseded versions" in the same file with its reason.
- **segment / turn** — one human prompt plus everything the agent did before the next prompt. The unit `reindex` imports, keyed by turn uuid for idempotency.
- **work chain** — the ordered, repeat-collapsed trace of tool calls in a turn.
- **the store** — `.dolly/` itself.
- **LooseRef** — the refusal a write gets when its ref is only a guess; it lists the candidates and the id to use.
- **private note** — a step body kept in `.local/private/<id>.md` (`dolly step --private`), never committed; the log line says one exists.
- **`[redacted:<kind>]`** — what the scrubber leaves where a secret was.
- **hub** — a file touched by more than 40% of the tasks that recorded files; overlap on hubs alone is not a relation.
- **install manifest** — `~/.dolly/install/manifest.json`: what dolly wrote where, with hashes and backups; what `uninstall` and `doctor` trust.

## Lessons

- Give test fixtures real paths (transcript `cwd`, the project dir). `tests/hooks.test.mjs` used `cwd: '/unused'`, which hid every Edit until the auto-log floor depended on files.
- Append criteria with `dolly spec --add-criteria`; `--criteria` is the whole list and dropping any needs `--replace-criteria` (q2wsmks8 lost its planned criteria before that guard existed).
- A test that fakes a branch by rewriting files must reset every record, not just log.jsonl — steps.jsonl and spec.md too.
- A test that runs the CLI with the repo as cwd reads the repo's own store, and now caches into it: give every spawned CLI a temp cwd or `DOLLY_DIR`.
- Features added after a merge-safety pass need their own two-clone test: `--add-criteria` (added after the event rework) wrote a whole-section replace and lost one branch's criterion until the full-package merge test caught it.
- A shell `cd` that fails silently runs the next command in the wrong directory; scripts that touch stores set `DOLLY_DIR` or check the cwd first (an agent migrated the worktree's own store this way).

