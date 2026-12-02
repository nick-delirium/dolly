# Changelog

All notable changes to dolly are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The store's own schema version (`config.json` → `version`) is separate from the package version and is called out wherever it moves.

## [Unreleased]

## [2.0.0] - 2026-12-02

The post-1.0 hardening release: merge-safe step storage, refs that cannot write to the wrong task, secret redaction, a per-machine cache, `dolly doctor`, `dolly uninstall`, MCP roots, better recall, `dolly pr` and an opt-in commit trailer. **The store moves from schema v8 to v10**, and a 1.0 dolly refuses to write a store this version has touched: upgrade every machine that writes the store. Read **Upgrade notes** at the end of this section before upgrading a shared repo.

### Breaking

- **Store schema v10.** v9 (applied automatically on the first command) stamps the store and switches the log to merge-safe events; v10 (`dolly migrate`, explicit) records every step body in `context/steps.jsonl`. dolly 1.0 refuses to write a v9 or v10 store, by design.
- **Writes refuse a fuzzy ref.** `step`, `spec`, `status`, `plan set|qa|finalize`, `compact --save`, `pr --create` and the MCP write tools take only a ref that names one task: the id or a 4+ character prefix of it, the slug, the exact title, a run of whole words only one title has, or `current`. Anything looser exits 1 with the candidates (a terminal gets a picker). Reads still guess, and now say which task they picked. Scripts that wrote with `dolly status billing working`-style refs must pass the id.
- **Hand edits to `task.md` and `steps.md` are held, not rebuilt over.** Both are renderings of `log.jsonl` / `steps.jsonl`. Whole log entries and step blocks a merge or an older dolly left in a rendering are imported — step blocks a union merge wove together are recovered whole from the merge's parents in git when that accounts for every line; anything else is reported (once per command) and the file is left alone until you record the text with dolly and delete the file. 1.0 silently re-rendered over them.
- **New step ids carry a random suffix:** `0013-alice~k3x9` (refs `steps.md#0013-alice~k3x9`). Old `0013` / `0013-alice` refs keep resolving; a ref that now names two steps is refused with the candidates.
- **The Claude Code plugin no longer registers the MCP server.** MCP is opt-in everywhere; plugin users who used it run `dolly install claude --global --mcp`.
- **A committed `install.scope: "global"` is ignored** (with a warning). Only your gitignored `local.json` or `--global` can send installs into your home: `dolly config set install.scope global`.
- **Capture switches are local-only when they widen capture.** `reindex.autoLog`, `reindex.autoLogOnlyWhenWorking`, `reindex.includeThinking` and `redact` in the shared `config.json` may only narrow what is recorded; turning capture up is written to and read from `local.json`.
- **The plan gate is stricter.** `plan check` / `plan finalize` now also fail on a section that still holds a `TBD` anywhere (not only on a line of its own), a section with no real words, Success Criteria with no `- [ ]` statement, and an unchecked Open Question. Finalizing logs `status planning → todo`.
- **`dolly spec --criteria` no longer drops criteria silently.** It is still the whole new list, but a criterion whose text did not change keeps its tick, and dropping any is refused unless `--replace-criteria` is given. Use `--add-criteria` to append.
- **Text written to the store is scrubbed.** Credentials become `[redacted:<kind>]` and absolute paths under your home become `~` — in your own `-m`/`--detail`/specs/notes unless you set `redact false` in `local.json`, and always in machine-derived text (auto-log, `reindex`, the opencode mirror).
- **More agents are recognised as agents** — Codex, Cursor's agent, Gemini CLI, pi, opencode, Cline, Augment, Goose and the generic `AI_AGENT` / `AGENT` markers, not only Claude Code; `DOLLY_AGENT=1` for any harness not detected. Inside one, `status <ref> done`, `dolly review`, `uninstall --purge-store` and `pr --create` without `--yes` refuse, and the update notice stays quiet.
- **`-v` / `--version` counts only before the command;** after it `-v` is an ordinary word (`dolly new "add -v flag"` creates the task). Only one flag per command may read stdin (`-`). In `dolly status`, the status is the last word, so a several-word ref works.
- **When the repo has a `.dolly/` but you chose a private store**, auto-log pauses (and session start says so) until you pick one with `dolly init`.
- **Unmigrated tasks refuse `dolly compact` and `dolly reindex --rebuild`** until `dolly migrate` has recorded their steps in `steps.jsonl`.
- **The default `dolly context` fits a 20 KB budget.** Spec sections and older step bodies that do not fit are cut, each cut naming what was left out and where it is whole; `-n N` and `--full` still print everything they ask for.
- **`dolly recall` no longer silently searches a different word.** A word nothing contains is rewritten only when the fix is unambiguous; otherwise it prints `did you mean …?` (`suggest` in `--json`). A store that cannot be searched exits 1 instead of reporting 0 matches.

### Added

- **`dolly pr [ref] [--json] [--create [--yes] [--draft] [--base b]]`** — a task as a pull-request description from the store alone: short spec, criteria with ticks, hand-written steps and spec changes, files touched, the hand-over note as how to verify, the newest step note, and where the task lives. `--create` runs `gh pr create --title … --body-file …` (argv, no shell); it needs an exact ref, and `--yes` off a terminal. Private notes are never included; `@handles` are rendered as code so nobody is notified; the body is scrubbed again on the way out.
- **`dolly install git-hooks`** (opt-in, per repo, never detected) — a `commit-msg` hook adding `Dolly-Task: <id>` for the current task, once. It skips messages that already have one, empty messages, merges, rebases, cherry-picks and reverts; it is a no-op without dolly on PATH and never fails or slows a commit. Respects `core.hooksPath` and worktrees, adds its lines under the shebang of an existing shell hook, and refuses — with the line to add by hand — husky, lefthook, pre-commit and similar managed hooks, a `core.hooksPath` outside the repo, and symlinked, non-shell or non-executable hooks. `dolly uninstall git-hooks` restores the hook to its exact previous bytes.
- **`dolly doctor [--fix [--dry-run]] [--json]`** — store integrity, renderings, write lock, task cache, privacy (secrets and home paths in committed files), git wiring, installs, identity and versions, grouped; exit 1 on any error. Read-only and offline; works on stores every other command refuses. `--fix` repairs only what is safe and reversible. Recorded paths that no longer exist are one info line.
- **`dolly uninstall [agent…] [--local|--global] [--dry-run] [--yes] [--purge-store]`** — takes out what install put in, restoring shared files to their exact pre-install bytes where nothing else changed. The store stays; `--purge-store` moves it into the install backups after a typed confirmation at a terminal.
- **Install manifest** `~/.dolly/install/manifest.json` (0600): every file, block, JSON key, hook entry, TOML table and git-hook line install writes, with hashes and pre-install backups under `~/.dolly/install/backups/`. Installs from dolly 1.0 are recognised by content and adopted on the next `dolly install`.
- **Version-stamped instruction blocks** (`<!-- dolly X.Y.Z -->` inside the markers), so doctor can tell an older block from an edited one.
- **`dolly step --private`** — the detail stays in the gitignored `.dolly/.local/private/<id>.md`; the committed log line says only that a private note exists. `dolly context` shows your private notes to you.
- **`dolly spec --add-criteria c` and `--replace-criteria`.**
- **`dolly project <Section>`** prints one section of the brief whole.
- **Identity aliases:** `dolly config set aliases '{"alice":["alice-old"]}'` (shared) folds one person's handles in the board, `--mine`, `current` and step numbering; history is not rewritten.
- **MCP:** the store per call is `DOLLY_DIR`, then the call's `project` argument (absolute path, `file://` URI or a root's name), then the client's roots, then the server's working directory. Protocol revisions 2024-11-05 through 2025-11-25.
- **Per-machine task cache** in `.dolly/.local/cache/tasks.json`; `DOLLY_NO_CACHE=1` runs without it.
- **Recall:** camelCase identifiers indexed whole and by their words (`save task` finds `saveTask`), stemming (`merge`/`merged`/`merging`), CJK by character pairs, Cyrillic endings; `--kind decision` also reads parent headings, labelled lines (`Rejected:`) and decision phrases in prose.
- **`dolly why` follows git renames;** typed paths are resolved from where you typed them, and in the store's recorded case.
- **CI** (`.github/workflows/ci.yml`): the workflow from 1.0.1 (`npm ci && npm test` on Node 20/22/24 on Linux and Node 22 on macOS, plus `npm pack` and a smoke run of the installed tarball), with the smoke run extended to refs on writes, `dolly pr`, `dolly doctor`, the commit trailer and `dolly uninstall`.
- `CHANGELOG.md` and `SECURITY.md`, shipped in the npm package.

### Changed

- **Step storage:** each task's step bodies are recorded one JSON line each in `context/steps.jsonl`; `steps.md` and `steps.compacted.md` are rendered from it. Log events carry a logical clock, criteria ticks, appends and removals are keyed by the criterion's text (two branches' `--add-criteria` both stay; a `--replace-criteria` drops only what its writer listed, never a criterion added on a branch it had not seen), the spec version is a maximum, and every log line is its own append — two teammates' offline work on one task merges with `merge=union` and no conflict, and both clones of a merge fold the same `task.md` whichever way it went.
- **Reads are fault-isolated:** a damaged line is skipped and reported; a task that cannot be read is listed as BROKEN on the board and never stops the rest of the store.
- **The write lock** carries a nonce and the host; steals are serialised and a live local holder is never stolen from.
- **Hooks never fail the host:** `dolly hook …` and the statusline always exit 0, wait at most ~3 s in all (stdin 0.5 s, each child process 1 s, the store lock 1 s), never reach the network and never call `gh`. The statusline never migrates or writes.
- **Auto-log follows git:** a turn is logged when the working tree changed since the previous turn and the turn used a write-capable tool, or when the transcript names edits — changes made through Bash or subagents count. Recorded paths are project-relative.
- **Session attach:** a conversation adopts a session id only from its own harness process; the pi extension and opencode plugin pass `DOLLY_SESSION_ID`.
- **Session start** quotes store text (`> ` on every line), strips escapes and control characters, and caps each piece within ~2 KB.
- **Everything printed from the store** has terminal escapes, C0/C1 controls and bidi overrides removed.
- **`dolly context`** carries the brief's Invariants up to ~4 KB (other brief sections 1.5 KB, newest bullets first) and keeps the newest bullets of a cut section.
- **Dreams:** the 40 KB material cap is in bytes; agent notes come before prompts, commits and auto-logged turns; `--through` in the future is refused; Lessons extraction handles wrapped and numbered bullets and near-duplicates.
- **Hub files** (shared by more than 40% of tasks, was 25%) are what `context` drops from related tasks.
- **Performance:** commands read each task once per run and reuse what the cache derived; `board`, session start and the statusline at 1k tasks dropped from ~2 s to ~0.1 s. The working-tree snapshot that session start (for a conversation that has a task) and every turn's auto-log take no longer has git walk the store: at 5k tasks it was more than half of a session start.
- **opencode plugin:** remembers "no store here", scrubs its turn mirror, writes it only where there is a store, and prunes it after 60 days.

### Fixed

- `dolly doctor` no longer reports an elided example such as `` `Authorization: Bearer sk-live-…` `` as a committed secret: a value that ends in or contains `…` / `...`, or is masked (`sk-****1234`, `ghp_xxxx…`, `<token>`), is a placeholder — neither redacted on write nor reported.
- `dolly doctor` says "an auth-header", not "a auth-header".
- A `fail()` inside a hook exited 1 past the hook's catch-all; an unknown hook, or a hook or statusline flag this dolly does not know (a newer plugin calling an older binary), no longer fails the host.
- Auto-migration no longer writes without the store lock.
- A hook reading stdin no longer hangs under a harness that holds stdin open.
- `recall` overflowed the stack on very large stores (spread push).
- A spec version bump over a file holding merge-conflict markers is refused instead of burying the conflict.
- A dream stamped in the future, and alias configurations that cannot mean what they say, are reported by `doctor`.

### Security

- **The store is treated as untrusted input** (it arrives through git from anyone who can push): escapes stripped from everything printed, store text quoted and labelled as notes in session start, damaged or doctored records skipped, ids validated before they become paths.
- **Secrets and home paths are scrubbed on every store write** (see Breaking). Shape-based and name-based, never entropy alone; see `SECURITY.md` for its limits.
- **A cloned repo's config cannot widen capture, choose your identity, or send `dolly install` into your home.**
- **`gh` is never called from a hook or an agent-run command** (identity falls back to the cached answer or git).
- **MCP writes never create a store** in your home directory, at `/`, or outside a git repository.
- **Install never removes or overwrites a file it cannot prove it wrote**, and backs up what it changes; the manifest and backups are private (0600 / 0700).

### Upgrade notes

For a 1.0 user, in order:

1. Upgrade dolly on every machine, and ask teammates who write the same store to do the same — a 1.0 dolly refuses to write a v9/v10 store.
2. In each project: `dolly migrate --dry-run`, then `dolly migrate`. Commit `.dolly/` (the v9 stamp, `.gitattributes` lines and the new `steps.jsonl` files). A branch still on 1.0 that is merged later is taken in: its steps arrive through `log.jsonl` and `steps.md`, and where git's union wove its step blocks into the upgraded branch's, the next command recovers them whole from the merge's parents in git (`dolly doctor --fix` does the same). Merge it as a merge, not a rebase or squash — only a merge leaves both sides in git to recover from; if the woven file still cannot be accounted for, dolly holds it and tells you, as for any hand edit.
3. `dolly install` in each project (and `dolly install --global` if you installed globally): refreshes the stamped instruction blocks, skills and commands and adopts the 1.0 install into the manifest. pi users: `dolly install pi --global` for the new extension.
4. If you relied on a committed `install.scope: "global"`: `dolly config set install.scope global`.
5. Claude Code plugin users who used its MCP server: `dolly install claude --global --mcp`.
6. Scripts and docs that pass fuzzy refs to write commands: pass the task id.
7. `dolly doctor` (and `dolly doctor --fix` for the safe repairs). If it reports secrets already committed, rotate them — dolly does not rewrite history.
8. Optional: `dolly install git-hooks` for `Dolly-Task:` trailers.

## [1.0.1] - 2026-11-26

### Fixed

- **opencode sessions attach.** dolly reads `OPENCODE_SESSION_ID`, which opencode exports to every shell its agent runs, so a task picked up in opencode is attached and its turns are auto-logged. `dolly continue` reopens an opencode session with `opencode --session <id>` and says why it cannot `--fork` one.
- **An unknown status is refused before anything is written**: `dolly new --status`, `dolly plan finalize --status`, steps and status moves all go through one check, so a typo (`in-progress` for `working`) no longer files a task every reader then ignores.

### Added

- CI, CodeQL and Dependabot workflows.

## [1.0.0] - 2026-11-20

First release published to npm as `@dlrm/dolly`, with `latest` and `next` update channels and `dolly update`. Store schema v8 (`log.jsonl` per task, author-stamped step ids).

## [0.1.0] - 2026-08-07

First tagged version.

[Unreleased]: https://github.com/nick-delirium/dolly/compare/v2.0.0...HEAD
[2.0.0]: https://github.com/nick-delirium/dolly/compare/v1.0.0...v2.0.0
[1.0.0]: https://github.com/nick-delirium/dolly/compare/v0.1.0...v1.0.0
[0.1.0]: https://github.com/nick-delirium/dolly/releases/tag/v0.1.0
