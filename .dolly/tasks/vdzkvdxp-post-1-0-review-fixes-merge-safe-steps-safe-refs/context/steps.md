<!-- dolly steps · task vdzkvdxp · append-only, newest at the bottom -->
# Full step context — Post-1.0 review fixes: merge-safe steps, safe refs, redaction, cache, doctor/uninstall, MCP roots, dolly pr

Short summaries live in `../task.md`. Each entry below is the full context of one step:
decisions and why, options rejected, gotchas, snippets, what to do next.

<!-- dolly:step 0001-nick-delirium -->
## 0001 · 2026-12-01T13:31:35Z · @nick-delirium

- task status: working
- files: `src/cli.ts`, `src/commands/shared.ts`, `src/commands/help.ts`, `src/commands/tasks.ts`, `src/commands/plan.ts`, `src/commands/recall.ts`, `src/commands/curate.ts`, `src/commands/conversation.ts`, `src/commands/setup.ts`, `src/commands/maintenance.ts`, `src/commands/hooks.ts`

## What
WP0 of the review-fixes pass: `src/cli.ts` (2,076 lines) split with no behaviour change. Work lives uncommitted in the worktree `.claude/worktrees/review-fixes` (detached at 35f0521); the linked checkout stays on the stable build until the last package.

## Layout
- `src/cli.ts` (349): bin entry — FLAGS, ALIAS_OF, writesStore, NO_AUTO, INTERACTIVE_WRITERS, guardStoreVersion, notifyUpdate, warnStoreConflict, main (hook catch-all → version gate → conflict warning → update notice → lock), dispatch.
- `src/commands/`: shared (fail, guardDone, openStore, textFrom, refArg, jsonOut, resolveRef, taskJson, warnOverlap), help, tasks, plan, recall, curate, conversation, setup, maintenance, hooks (cmdHook, sessionStartContext, autoLog, statusline).

## Verified
363/363 tests, no test edited. stdout/stderr/exit identical for 19 commands against a store copy, and 108 invocations against a build of the original source (only `update --dry-run` differs: it reports where the binary lives).

## Found while moving (unchanged; for later packages)
- The hook catch-all only catches throws: `fail()` → process.exit bypasses it, so `dolly hook bogus` and `dolly hook session-start --bogus` exit 1. "Hooks never fail the host" is only partly true.
- Auto-migration writes without the lock, on read-only commands too.
- statusline has no hook-style protection (version gate, auto-migrate, exit 1 on throw).
- Aliases are listed in three places (ALIAS_OF, writesStore, dispatch); one missing from writesStore runs unlocked.
- Each run locates the store 5–6 times.
- `init --yes` writes without the lock (INTERACTIVE_WRITERS).
- `hookPayload` reads stdin to EOF whenever it is not a TTY — a harness holding stdin open would hang (untested).
- Dead code: `tailLines` in commands/hooks.ts.
- New commands need: FLAGS entry, HELP line, dispatch case, writesStore case if they write; `doctor`/`uninstall` must be in NO_AUTO or the gate repairs drift before doctor sees it.
- `src/commands/` (code) vs top-level `commands/` (slash-command markdown) — easy to confuse.

## Next
WP1 integrity core (step storage, line-level events, lock, fault isolation, safe appends).
<!-- /dolly:step 0001-nick-delirium -->

<!-- dolly:step 0002-nick-delirium -->
## 0002 · 2026-12-01T14:34:51Z · @nick-delirium

- task status: working
- files: `src/core/steplog.ts`, `src/core/renderings.ts`, `src/core/validate.ts`, `src/core/problems.ts`, `src/core/log.ts`, `src/core/lock.ts`, `src/core/task.ts`, `src/migrate.ts`, `src/core/fsx.ts`

WP1 (integrity core) landed in the worktree `.claude/worktrees/review-fixes`, uncommitted. Verified by the orchestrator: `npm test` 406/406; a two-clone offline merge of 3+3 steps with detail merges with no conflict and all six bodies intact; migrating a copy of this repo's store (33 tasks) changed only `.gitattributes` and `config.json` — every steps.md / task.md byte-identical; second `migrate` is a no-op.

## Decisions
- **Step storage:** `context/steps.jsonl`, one JSON line per record (head/step/rollup/moved/drop), append-only. `steps.md` and `steps.compacted.md` are renderings, never parsed back. Rejected: one file per step; markdown as the record (unfixable under union merge).
- **Step ids:** `NNNN-user~xxxx` (4 random chars). Old `0013` / `0013-alice` keep resolving; ambiguous refs are refused with candidates.
- **Store versions:** v9 (auto: stamp + .gitattributes, switches on v2 events) and v10 (explicit `dolly migrate`: imports steps into steps.jsonl). STORE_VERSION = 10.
- **Events v2:** logical clock `c`; criteria ticks keyed (`crit`); `spec` is a max; first Log write is an append; a replace keeps appended lines; first base line in the file wins; `updated` ignores stamps >1h ahead.
- **Renderings are never written over text the record lacks:** whole entries/blocks are imported, anything else is held and reported until the file is deleted.
- **Lock:** nonce + host, serialised steals, live local holder never stolen from, `assertLocksHeld` before appends, stdin for `-` flags read before the lock.
- **Untrusted on read:** `validate.ts`; bad lines skipped and reported; an unreadable task is listed BROKEN, never fatal.
- Spec versions stay in spec.md (a genuine conflict should stop git); bump over conflict markers refused.

## New modules
`src/core/{steplog,renderings,validate,problems}.ts`. `problems.storeProblems(store)` is the seam for `doctor`; `store.taskSourceFiles(dir)` is the cache key for the perf package.

## Deferred / risks
- `## ` inside code fences is still demoted (needs sections-as-structure; test documents it).
- A hand edit to task.md / steps.md is now held and warned about on every command until the file is deleted — noisier than 1.0's silent rebuild.
- After a git merge the renderings are re-rendered by the next command, leaving the tree dirty until committed.
- Per-command cost up on this store (board ~118→150 ms) from drift checks; the cache package should absorb it.
- Unmigrated tasks refuse `compact` and `reindex --rebuild` until `dolly migrate`.
- Not tested: real cross-host locks, Windows signals, power-loss durability.

## Next
WP2 refs / untrusted input / redaction / gates, then cache, install/doctor/uninstall/MCP roots, retrieval quality, `dolly pr` + CI + docs.
<!-- /dolly:step 0002-nick-delirium -->

<!-- dolly:step 0003-nick-delirium -->
## 0003 · 2026-12-01T15:11:31Z · @nick-delirium

- task status: working
- files: `src/core/redact.ts`, `src/core/store.ts`, `src/core/task.ts`, `src/core/plan.ts`, `src/core/session.ts`, `src/core/tty.ts`, `src/core/render.ts`, `src/commands/shared.ts`, `src/commands/hooks.ts`, `src/mcp.ts`, `src/reindex.ts`

WP2 (refs, untrusted input, redaction, gates, arg parsing) landed in the worktree `.claude/worktrees/review-fixes`, uncommitted. Verified by the orchestrator: `npm test` 440/440, tsc clean; on a store copy `dolly status billing working` is refused with the candidate id, a read with the same ref says which task it guessed, secrets in `-m` are stored as `[redacted:kind]` while a git SHA and a UUID survive, `--private` keeps the body out of steps.jsonl and task.md. No store-version change.

## Decisions
- **Refs:** `Store.resolveMatch(ref, 'read'|'write')`. A write takes current / id / 4+ id prefix / slug / exact title / a whole-word run only one title has; anything else throws `LooseRef` with candidates. Reads may guess and say which task. Same policy through MCP.
- **Scrubber:** `src/core/redact.ts`, shape-based kinds (github/gitlab/aws/slack/stripe/openai/anthropic/google/npm/hf tokens, jwt, private keys) plus context kinds (auth header, bearer, password flags, URL userinfo, secret-named assignments; entropy fallback only next to a weak key name). Idempotent, linear. Home paths → `~`. Runs in `forStore` before any clipping on every store write; machine-derived text is always scrubbed, own text unless local.json `redact: false`.
- **`dolly step --private`:** body in `.dolly/.local/private/<task-id>.md` (gitignored); the committed log line says a private note exists.
- **Capture switches local-only:** `reindex.autoLog`, `autoLogOnlyWhenWorking`, `includeThinking`, `redact` — the shared config may only narrow.
- **Store conflict:** `Store.init` no longer records a repo store over a user's private choice; auto-log pauses until `dolly init`.
- **Session start:** store text labelled and quoted with `> `, capped (~2KB); `printable()` strips escapes/controls/bidi on everything printed.
- **Plan gate:** any TBD, a section with no real word, non-checkbox criteria, or an unchecked open question blocks; finalize logs `status planning → todo`.
- **Criteria:** `--add-criteria`; `--criteria` keeps ticks for unchanged text and refuses to drop without `--replace-criteria`; the log names what was added/removed.
- **Human gate:** `AGENT_ENV` markers + `DOLLY_AGENT=1`.
- **Args:** `-v` only before the command; `-m`/`--note`/`--reason`/`--title`/`-q`/`-a` read stdin on `-` (one per command); status is the last word of `dolly status`.

## Deferred / risks
- opencode mirror file itself still unscrubbed (cache/hooks package); secrets already committed are not rewritten (doctor scans with `storeTextProblems`).
- Titles and tags are not scrubbed.
- README examples still show fuzzy refs on writes (docs package).
- Most third-party agent env markers are unverified; the TTY picker for confirming a loose write ref is untested.
- Possibly flaky pre-existing test: tests/log.test.mjs "two teammates offline…" failed once in five runs for the agent (suspected same-second timing in planCompaction).

## Next
WP3 cache / perf / hooks / auto-log.
<!-- /dolly:step 0003-nick-delirium -->

<!-- dolly:step 0004-nick-delirium -->
## 0004 · 2026-12-01T16:29:20Z · @nick-delirium

- task status: working
- files: `src/core/taskcache.ts`, `src/core/run.ts`, `src/core/store.ts`, `src/core/recall.ts`, `src/core/identity.ts`, `src/core/git.ts`, `src/core/session.ts`, `src/commands/hooks.ts`, `src/migrate.ts`, `src/mcp.ts`, `plugins/opencode.js`

WP3 (cache, perf, hooks, auto-log, session attach, opencode plugin) landed in the worktree `.claude/worktrees/review-fixes`, uncommitted. Verified by the orchestrator: `npm test` 468/468, tsc clean, HEAD 35f0521, plugin copies identical; on 1k- and 5k-task stores `board` output is byte-identical with the cache cold, warm and off (`DOLLY_NO_CACHE=1`). No store-version change.

**WORK IS PAUSED HERE at the user's request (2026-12-01).** Remaining packages, in order: WP4 install safety / `dolly uninstall` / `dolly doctor` / MCP roots; WP5 recall / why / context / dream quality + identity aliases; WP6 `dolly pr`, git-hooks trailer, CI workflow, copy/README guard tests, README / CHANGELOG / SECURITY.md; then test the complete package (npm pack into a temp prefix, smoke, migrate a store copy) and update the local install (move worktree changes into the main checkout on branch `review-fixes`, build, `dolly migrate`, `dolly install`, apply the brief wording with `dolly project set`). The brief for every package is the task spec (WPn sections).

## Decisions
- **Cache:** `src/core/taskcache.ts`, one disposable file `.dolly/.local/cache/tasks.json`. Key per task = sha1 of inode:size:mtime:ctime of every file the fold reads; entries whose files changed within 3 s of being read are never reused (git's racy-clean rule); the dolly build is part of the key; the fold's time window (`log.foldWindow`) bounds reuse so future-stamped events still come due. Written whole by temp+rename, never under the lock, only where `.local/` is gitignored. Bodies are not cached (folded lazily). `storeProblems` never reads the cache.
- **Per-command memo:** `src/core/run.ts` — store location, scan, identity, git rev-parse and the migration probe are computed once per command; taking the lock forgets the memo.
- **Hooks never fail the host:** hooks and statusline run in `runInHost`; `fail()` throws there; exit is always 0; at most 3 s of waiting (stdin 0.5 s, each child 1 s, lock 1 s); gh is never called from a hook or an agent-run command; every git call has a timeout. Statusline never migrates or writes.
- **Auto-log:** `.local/trees.json` snapshots git state per conversation; a turn counts as work when the tree changed since the previous turn AND the turn used a write-capable tool, or the transcript names edits (subagents included). Paths are project-relative.
- **Session attach:** session start records the session id under the harness process; a dolly process with no session id adopts it only when that same live process is one of its parents. pi extension and opencode v1 plugin now pass `DOLLY_SESSION_ID`.
- **recall:** spread-push overflow fixed (`pushAll`); a store that cannot be searched exits 1 instead of "0 matches". No BM25 index cache — left out deliberately.
- **opencode plugin:** negative cache for "no store here", mirror scrubbed and store-gated, pruned after 60 days.

## Timings (agent, M4, median ms, warm): 1k tasks board 90 / session-start 94 / statusline 85 / step 131 (was ~1.7–2.1 s); 5k board 227 / session-start 229 / statusline 214 (was 8.5–9.6 s).
Orchestrator's own run on copies: 1k board ~107, statusline ~103, session-start ~108; 5k board ~230, statusline 250–550, **session-start 515–630** (above the 400 ms target and above the agent's 229 — my copy was not a git repo and had fresh mtimes; re-measure in a git repo before calling the 5k target met).

## Deferred / risks
- recall at 5k still 4.5–7 s (no text index).
- First command after an upgrade re-derives everything (2–5 s at 5k); a cold hook at that size exceeds 3 s on CPU alone.
- opencode `tool.execute.before` shape and pi `ctx` passing are unverified against real harnesses; no process-tree attach on Windows.
- Two conversations in one checkout that both run Bash can be credited with each other's edits.
- Users must re-run `dolly install pi` to get the new extension.
- A test (`tests/wizard.test.mjs`) used to read the repo's own store; fixed to use a temp dir. Lesson: every spawned CLI in a test needs a temp cwd or DOLLY_DIR.
<!-- /dolly:step 0004-nick-delirium -->

<!-- dolly:step 0005-nick-delirium -->
## 0005 · 2026-12-02T12:49:21Z · @nick-delirium

- task status: working
- files: `src/install.ts`, `src/footprint.ts`, `src/uninstall.ts`, `src/doctor.ts`, `src/mcp.ts`, `src/core/manifest.ts`, `src/core/shipped.ts`, `src/core/jsonedit.ts`, `src/core/tomledit.ts`, `src/commands/doctor.ts`, `src/commands/setup.ts`, `Makefile`

WP4 (install safety, `dolly uninstall`, `dolly doctor`, MCP roots) landed in the worktree `.claude/worktrees/review-fixes`, uncommitted. Verified by the orchestrator: `npm test` 509/509, tsc clean, HEAD 35f0521; real `~/.dolly/install` does not exist (nothing leaked to the real home); in a sandboxed home, `install claude --global` + `install claude` then `uninstall --yes` left every file under home and repo byte-identical to before; `doctor` on a copy of this repo's v8 store reports the pending v10 migrate, missing .gitattributes lines (fixable), and exits 1.

## Decisions
- **Manifest:** `~/.dolly/install/manifest.json` (0600) records every file, block, JSON key and hook dolly wrote, with hashes and pre-install backups under `~/.dolly/install/backups/`. Every install write goes through a `Footprint` (`src/footprint.ts`).
- **Ownership rule:** a file is replaced/removed only when its bytes are provably dolly's — manifest hash, the frozen ≤1.0 fingerprint table (`src/core/shipped.ts`), or exactly what this dolly writes. Anything else is backed up before an overwrite and never pruned.
- **1.0 installs (no manifest):** recognised by bytes and adopted on the next `dolly install`.
- **Instruction block is version-stamped** (`<!-- dolly X.Y.Z -->` inside the markers); doctor classifies current / stale / edited / newer.
- **`install.scope: global` counts only from local.json or `--global`** — a committed value is ignored with a warning.
- **`dolly uninstall`:** all agents and both scopes by default; restores a shared file to its exact pre-install bytes when nothing else changed; needs `--yes` off a terminal; `--purge-store` refused inside an agent, needs a typed confirmation, and moves the store to backups.
- **`dolly doctor`:** groups store / renderings / lock / cache / privacy / git / install / identity / versions; exit 1 on any error; `--json`; read-only, no network; `--fix` only re-renders lagging renderings, clears a bad cache or dead lock, appends missing .gitignore/.gitattributes lines, refreshes a stale block, re-runs a recorded install. Never touches a hand-edited block or a secret, never migrates.
- **MCP:** store per call = DOLLY_DIR → `project` arg → client roots → cwd; roots fetched only when the client declares them, re-asked on `roots/list_changed`; protocol 2024-11-05…2025-11-25, batches only under 2025-03-26; an MCP write never creates a store in $HOME, /, or a non-git cwd. `mcpServers` removed from the Claude plugin manifest (opt in with `dolly install claude --global --mcp`).

## Deferred / risks
- MCP 2026-07-28 (handshake-less, roots deprecated) not implemented; `CODEX_HOME` not honoured.
- Stamps say 1.0.0 until the version is bumped at release.
- MCP tool-list budget has 36 bytes of headroom.
- Concurrent installs can lose each other's manifest entries (never files). Backups accumulate.
- Roots untested against real clients.
- Orchestrator saw: doctor flags the brief's own example `Authorization: Bearer sk-live-…` in spec.md as a secret (an ellipsis-terminated example should count as a placeholder), and prints "a auth-header" — both handed to the docs package as loose ends.

## What a 1.0 user runs after upgrading
`dolly install` (and `--global` if used) once per project; plugin users wanting MCP: `dolly install claude --global --mcp`; `dolly config set install.scope global` if they relied on a committed value.

## Next
WP5 retrieval quality, then WP6 `dolly pr` / CI / docs, full-package test, local install update.
<!-- /dolly:step 0005-nick-delirium -->

<!-- dolly:step 0006-nick-delirium -->
## 0006 · 2026-12-02T13:34:43Z · @nick-delirium

- task status: working
- files: `src/core/recall.ts`, `src/core/related.ts`, `src/core/render.ts`, `src/core/dream.ts`, `src/core/project.ts`, `src/core/identity.ts`, `src/core/task.ts`, `src/core/git.ts`, `src/core/transcript.ts`, `src/reindex.ts`, `src/commands/curate.ts`

WP5 (retrieval quality) landed in the worktree `.claude/worktrees/review-fixes`, uncommitted. Verified by the orchestrator: `npm test` 534/534, tsc clean, HEAD 35f0521; on a migrated copy of this store `recall jest` is no longer rewritten to "test", `recall rejected --kind decision` returns hits, default `context` on the largest tasks is 11.6–19.2 KB, `why src/core/lock.ts` lists 3 tasks.

## Decisions
- **Stemmer:** final -e dropped, -tion/-sion folded, -ing/-ed/plurals; merge/merged/merging share a stem.
- **Tokeniser:** camelCase identifiers indexed whole plus their words; a query's 2–4 words are also tried joined (`save task` → `saveTask`); CJK by character pairs; Cyrillic endings stripped.
- **Typos:** a query word is rewritten only when confident (adjacent swap, or 1 edit in 6+ letters, 2 in 9+; clear winner; not in a ~150-word known list). Otherwise `no matches for "jest"; did you mean "test"?` (`suggest` in --json).
- **Ranking:** a task title is its own unit at weight 0.35; empty headings are not units.
- **`--kind decision`** reads headings, parent headings, labelled lines and decision phrases in prose.
- **`--since`:** one parser for recall and dream (h/d/w/m or a date); compares instants across all stamp shapes.
- **Paths:** recorded form is project-relative posix; typed paths go through `task.typedFile` (cwd, case, symlinks); `why` follows git renames via `git.fileHistory`.
- **Hub threshold** 0.25 → 0.4.
- **Context budget:** 20 KB for a default `dolly context` (`-n N` / `--full` unbudgeted); every cut names what was left out; brief sections keep their NEWEST bullets; new `dolly project <Section>` prints one section whole.
- **Dream:** 40 KB is a real byte cap; fill order events → agent notes → prompts → commits → auto-steps, newest first; future `--through` refused; lessons extraction handles wrapped/numbered bullets and near-duplicates; nudge past 20 Lessons.
- **Auto-steps:** the real request is printed whole before carried clarifications; `proseOf` keeps lines starting with bold or a digit.
- **Aliases:** shared config `aliases: {canonical: [handles]}`, folded at read time, nothing rewritten.

## Evaluation
Recall hits@3 on a fixed 33-query set: 17 → 31. Timings unchanged at 30 tasks; at 1k recall 791 → 635 ms, why 994 → 808 ms.

## Deferred / risks
- No cached BM25 index (recall at 5k still seconds).
- With the 1500-byte per-section cap only the newest 4 of this repo's 13 Invariants show in `context` — handed to the docs package to raise the Invariants cap if the footprint allows.
- `related.recordedFilesGone(store)` exists but is not wired into doctor.
- Absolute paths recorded on another machine are not folded; rename-following is not applied to `context`'s related tasks.
- CJK/Cyrillic quality unverified on real text.

## Next
WP6 `dolly pr`, git-hooks trailer, CI, guard tests, README / CHANGELOG / SECURITY.md; then the full-package test and the local install update.
<!-- /dolly:step 0006-nick-delirium -->

<!-- dolly:step 0007-nick-delirium~47ky -->
## 0007 · 2026-12-02T15:20:22Z · @nick-delirium

- task status: working
- files: `src/core/pr.ts`, `src/commands/pr.ts`, `src/core/recover.ts`, `src/core/log.ts`, `src/core/git.ts`, `src/install.ts`, `src/footprint.ts`, `.github/workflows/ci.yml`, `README.md`, `CHANGELOG.md`, `SECURITY.md`, `tests/migrate-steps.test.mjs`, `tests/helpers.mjs`

WP6 landed, the complete package was tested end to end, three defects found by that testing were fixed, and the work was moved from the worktree into the main checkout (branch `review-fixes`, **nothing committed**). The main checkout is the npm-linked live `dolly`, so the new build is live on this machine. `npm test` in the main checkout: 578/578; strict typecheck clean.

## WP6
- `dolly pr [ref] [--json] [--create [--yes] [--draft] [--base b]]` — a task as a PR description from the store only; `--create` shells to `gh pr create --body-file` (exact ref; `--yes` off a terminal). No MCP tool (budget).
- `dolly install git-hooks` (opt-in) — a `commit-msg` hook adding `Dolly-Task: <id>` once; refuses managed hook dirs (husky, lefthook, …); recorded in the manifest; uninstall restores exact bytes.
- `.github/workflows/ci.yml` — Node 18/20/22/24 × ubuntu/macos, plus pack + tarball smoke job. **Never ran on GitHub.**
- `tests/docs.test.mjs` guards the three copy sets, README's command list and MCP tool list/count.
- README rewritten for everything that changed; new CHANGELOG.md and SECURITY.md.
- Loose ends: elided example values (`sk-live-…`) are placeholders for the scrubber; Invariants get a 4 KB cap in `context`; `recordedFilesGone` is one info line in doctor.

## Defects found by full-package testing, all fixed
1. **Concurrent `--add-criteria` lost one criterion on merge** (it wrote a whole-section replace). Criteria are now keyed `crit` ops (`add` / `drop` / flip); same-clock events order by `at` then raw line, never file position, so both merge directions fold identically.
2. **`hook session-start` cost ~2× `board`** when the conversation had a task: `git status` walked the store for the tree snapshot. `treeState` now excludes the store by pathspec. Orchestrator's numbers with the packed build, warm: 1k tasks board 87 / statusline 85 / session-start 123 / stop 144 ms; 5k: 205 / 190 / 240 / 345 ms.
3. **A step logged by a 1.0 branch was not imported** when merged into a migrated branch that also added a step to the same task (git wove the two blocks in steps.md; dolly held the file). `src/core/recover.ts` now recovers the block from the merge's parents in git, all-or-nothing, deterministic; verified with the real 1.0 binary — carol's block byte-identical, doctor clean.

## Verified by the orchestrator with a packed tarball installed offline into a temp prefix
Two-clone offline merge (6 step bodies, 3 criteria, same result both directions); migration of a copy of this store (only .gitattributes and config.json differ, every steps.md / task.md byte-identical, second run a no-op); `dolly pr`; commit trailer; install → uninstall round trip; doctor; MCP roots (`roots/list` asked, store resolved from the client root); hooks and statusline exit 0 on a corrupt config and a garbage log line; the 1.0 binary refuses to write a v10 store.

## Local installation updated (2026-12-02)
- Worktree changes copied to the main checkout (143 files, verified identical), built there.
- This repo's store migrated to v10: 33 new `context/steps.jsonl`, `.gitattributes` +2 lines, `config.json` version; no task.md / steps.md changed.
- `dolly install claude --global --mcp`: skills and commands refreshed, old `memo.md` removed, the `~/.claude/CLAUDE.md` block updated (it no longer teaches `dolly related --files`), `settings.json` unchanged; backups under `~/.dolly/install/backups/`. Repo-local claude + opencode installs recorded in the manifest (no file changes).
- Project brief (Architecture, Conventions, Invariants, Glossary, Lessons) rewritten through `dolly project set`.
- Main-checkout-only edits after the transfer: every test file now imports `tests/isolate.mjs` (a test run alone no longer registers temp projects in the real `~/.dolly` index — 19 leaked entries were pruned); the "copy of this repo's own store" migration test un-migrates its copy first, since the repo's store is now v10.

## Open / for the human
- Nothing is committed. The worktree `.claude/worktrees/review-fixes` is now a stale duplicate and can be removed.
- Release should be 2.0.0 (store v8 → v10, breaking CLI behaviour); stamps say 1.0.0 until the version is bumped. CI has never run; Linux and Node 18/22 untested.
- The new binary stamps any v8 store to v9 on the first ordinary command there, after which dolly 1.0 refuses writes: do not commit that change in a repo shared with people still on 1.0 (`managed-saas` has an in-repo store and a remote).
- Deferred by design: recall has no index (seconds at 5k tasks); `## ` inside code fences is still demoted; MCP 2026-07-28 protocol; `CODEX_HOME`; titles/tags are not scrubbed; secrets already committed are reported by doctor, not rewritten.
- doctor here: 4 warnings for absolute home paths in two old tasks' steps, 2 for hooks registered both globally and in this repo.
<!-- /dolly:step 0007-nick-delirium~47ky -->

<!-- dolly:step 0009-nick-delirium~3gb6 -->
## 0009 · 2026-12-02T15:31:36Z · @nick-delirium

- task status: validating
- files: `src/core/session.ts`, `src/core/task.ts`, `src/core/plan.ts`, `src/commands/tasks.ts`, `src/commands/conversation.ts`, `.github/workflows/ci.yml`, `CHANGELOG.md`, `README.md`

_No detail note — entry kept for the full file list._
<!-- /dolly:step 0009-nick-delirium~3gb6 -->
