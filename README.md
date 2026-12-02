# dolly

**Task memory for coding agents, as markdown in your repo.**

dolly gives an agent a task board, a step log of what it did and why, and versioned specs — all plain files, committed with your code. So the next session picks up where the last one stopped instead of starting blind, and your teammates' agents read your history the same way yours read theirs.

Three things it does:

- **Remembers.** Every major step is logged with a timestamp, the GitHub handle who did it, the files it touched, and a full handoff note: decisions, options rejected, gotchas. With hooks installed this happens automatically.
- **Plans.** A planning interview that refuses to finish while any section is `_TBD_` or any question unanswered, then derives the spec from the answers.
- **Tracks.** `todo → planning → working → validating → done`, where `validating` means the agent is done and a human must verify. Agents never mark work done.

Installs into Claude Code (plugin, skills, slash commands, hooks, optional MCP), pi (skills and an extension giving the same auto-inject and auto-logging hooks), opencode (skills, slash commands, and a plugin giving the same context injection and auto-logging), ZCode (skills, slash commands and a hook-carrying plugin), and five other agents — plus, opt-in, a git hook that tags commits with their task. Zero runtime dependencies.

```
.dolly/
  config.json
  tasks/
    b4tk7s2m-oauth-login/
      task.md          # meta + short spec + criteria + one line per event   ← what everyone skims
      log.jsonl        # the append-only record task.md is rendered from
      context/
        spec.md        # current full spec on top, every superseded version below it
        steps.jsonl    # the append-only record of every step body, one line each
        steps.md       # full context of every step — rendered from steps.jsonl
        plan.md        # planning interview record (only when the task was planned)
```

A handful of files per task, not thirty. A task's whole history is a few diffs in a PR, and two teammates working one task offline merge without a conflict (see [Merging](#merging-two-teammates-one-task)).

## Merging: two teammates, one task

`task.md` and `steps.md` are what everyone reads, but not what dolly reads. Each is rendered from an append-only record of one JSON line per write, never edited: `task.md` from `log.jsonl` (store v8), the step bodies in `steps.md` and `steps.compacted.md` from `context/steps.jsonl` (store v10). A step is one line in each — its summary and counter bump in the log, its full body in the step record.

That makes offline work on one task mergeable. The store's own `.gitattributes` tells git to merge the two records, the renderings and the dream files as a **union**: both sides' lines are kept and git never stops on them. A union is exact for the records — every line is unique — and the next dolly command renders the markdown again from them. (A union of the markdown itself is not safe: on `steps.md` it collapses the lines both sides share, `- files: none` and blank lines, and weaves two people's step bodies into each other. That is why steps moved to a record in v10.)

What makes concurrent writes commute (store v9):

- events are ordered by a **logical clock** (one past the highest the writer saw), not the wall clock — a laptop two days ahead cannot outrank everything written after it, or freeze `updated` in the future. Events with the same clock settle by time, then by their own text, never by where the merge put them: both clones of one merge render the same `task.md`;
- every log line is its own append, the first one too — two teammates' first lines both stay;
- changing the criteria list is a set of keyed ops, by the criterion's text — alice's tick on #1 and bob's on #2 both stay; alice's `--add-criteria` and bob's both stay (the same text added twice is one line); a `--replace-criteria` drops only the criteria its writer listed, so a criterion added on a branch it never saw survives it, and a tick on a criterion another branch dropped does not bring it back. (A criteria section holding prose besides its checkboxes is still rewritten whole when that prose changes: the later write wins there.)
- the spec version is a maximum — two offline bumps to v2 are v2. Two rewrites of the full spec still conflict in `context/spec.md`, as they should; dolly refuses to bump a spec that holds conflict markers;
- step ids carry their author and a random suffix (`0013-alice~k3x9`), so two people's step 13 — or one person's step 13 on two branches — stay two steps with two refs. Anywhere a step number is typed, `13` resolves to your own, and `0013-alice` to alice's; dolly asks when that still names two.

A rendering is never written over text its record does not hold. If a merge brings in lines from a branch on an older dolly — log entries written straight into `task.md`, step blocks appended to `steps.md` — whole entries and whole blocks are imported into the record; anything else is reported on every command and the file left as it is, until someone records the text with dolly and deletes the file (it is then rendered again). A hand edit to a rendering is treated the same way.

The one exception is a branch still on dolly 1.0 merged after the rest of the team migrated: its step blocks and the upgraded branch's land in the same place in `steps.md`, and git's union weaves them into each other. The merge's parents still hold each side's `steps.md` whole, so the next ordinary command (or `dolly migrate`, or `dolly doctor --fix`) reads them from git — `MERGE_HEAD` while the merge is uncommitted, else the last few merges that touched the file — and records every whole block the record lacks, exactly as the drift import would (two people who repair the same merge write the same lines). It does so only when that accounts for every line of the woven file; otherwise nothing is recorded and the file stays held as above. Outside git, in a shallow clone without the parent, or when the file was edited after the merge, there is nothing to recover from. Hooks and the statusline never look.

## Install

Any of these gives you a `dolly` on your PATH; pick by whether you want to hack on it.

**From npm** (the package is `@dlrm/dolly`; the command is still `dolly`):

```bash
npm install -g @dlrm/dolly
```

**Pre-release snapshots** come from the `next` tag. Switch back to releases with `@latest`; either way, no uninstall is needed, and `dolly update` keeps you on the tag you picked:

```bash
npm install -g @dlrm/dolly@next
```

> **Installed dolly before it moved to `@dlrm/dolly`?** That copy is registered with npm as `dolly` and owns the `dolly` command, so installing the new package fails with `EEXIST: file already exists`. Remove the old one first: `npm uninstall -g dolly` (for an `npm link`, run `npm link` again in the checkout afterwards). The unscoped `dolly` package on npm is an unrelated project — never install it.

**From a clone** — same result, but you have the source:

```bash
git clone https://github.com/nick-delirium/dolly.git
cd dolly
npm install          # builds via the `prepare` script
npm install -g .     # or `npm link` if you want edits to take effect live
```

**Working on dolly itself** — `npm link` symlinks the global `dolly` at your checkout, so a rebuild is picked up immediately:

```bash
git clone https://github.com/nick-delirium/dolly.git && cd dolly
npm install && npm link
npm test             # builds, then runs the suite against dist/
```

Undo with `npm unlink -g dolly`. Requires Node ≥ 18 and nothing else — there are no runtime dependencies; TypeScript and `@types/node` are the only devDependencies.

Then, in whatever project you want task memory for:

```bash
cd your-project
dolly init
```

`dolly init` opens a short setup screen: where task memory lives, your username, which of the coding agents on your machine to wire, and whether to register the MCP server and the hooks. Every prompt opens on dolly's default, so pressing enter through it is the whole setup.

The username is asked outright, because one person often has several plausible handles (a GitHub login, a work email, a laptop account) and an auto-picked one is hard to remember later. The input offers your GitHub login when `gh` is signed in (`⏎ enter to use octocat · from GitHub`), else the name from your git config, else nothing: `Write your username`. Your OS account is never suggested. What you confirm is pinned in the gitignored `.dolly/local.json`, so your steps don't drift between aliases. Scripts pass `--user <handle>`.

Two answers are worth knowing before you run it:

- **task memory** — `.dolly/` in the repo (commit it; that's how teammates and their agents share the memory), or `~/.dolly/projects/` (private to you, nothing added to the repo). Switch either way later; the store moves with your tasks in it.
- **agent instructions** — written into this project (`CLAUDE.md`, `.claude/`, …) or into your user config (`~/.claude/`), so every project you open gets them.

Run `dolly init` again on an existing store and it reopens the same screen with your current settings filled in.

Scripts and CI have no terminal, so the wizard never runs there: pass `--yes` for the defaults, or spell it out — `dolly init --store local --agents claude,cursor --user octocat --no-mcp`. A bare `dolly init` with no terminal stops and tells you which flags it wanted rather than guessing.

### Claude Code (plugin)

The plugin gives you the hooks (auto-logging, session context) without editing `.claude/` yourself:

```bash
claude plugin marketplace add nick-delirium/dolly
claude plugin install dolly@dolly
```

The plugin drives the CLI, so install that too (see above) — `bin/dolly-hook.mjs` falls back to a `dolly` on PATH and exits 0 rather than breaking your session if it can't find one.

You get:

- **skills** `dolly` (memory, step logging) and `dolly-planning` (interview) — loaded automatically when relevant
- **slash commands** `/dolly:board` `/dolly:resume` `/dolly:step` `/dolly:dream` `/dolly:plan` `/dolly:spec` `/dolly:validate` `/dolly:adopt`
- **SessionStart hook** — a ~2KB index injected into every new session: the store, the repo's Overview, recently finished tasks, and the one task this conversation is on — its short spec and last outcome only when it is this conversation's or was touched this week (see [What a new session is handed](#what-a-new-session-is-handed)). The full read is `dolly context`.
- **Stop hook** — auto-logs a step for each finished turn (see [Automatic logging](#automatic-logging)), and nudges when a task goes quiet

`dolly install claude` registers the same hooks in `.claude/settings.json` if you'd rather not use the plugin (`--no-hooks` to skip).

Prefer files over a plugin? `dolly install claude` writes `.claude/skills/`, `.claude/commands/dolly/`, a `CLAUDE.md` block, the hooks in `.claude/settings.json`, and `.mcp.json` with `--mcp`. With the plugin enabled too, the plugin's hooks step aside for the settings ones; a `--global` install on top of the plugin writes only the `CLAUDE.md` block (and `~/.claude.json`'s MCP entry with `--mcp`).

The plugin registers no MCP server (1.0's did): MCP is opt-in everywhere — every agent dolly supports has a shell, and the CLI is the same surface without 13 tool schemas in every prompt. Plugin users who want it: `dolly install claude --global --mcp` adds it to `~/.claude.json`; elsewhere `--mcp`, or `dolly config set install.mcp true`.

### Local or global

Instructions are written **into the project** by default, so they land in the repo alongside `.dolly/` and your teammates get them on clone. Change the default per project:

```bash
dolly config set install.scope global    # write to ~/.claude/, ~/.claude.json instead (your local.json)
dolly config set install.mcp true        # also register the MCP server (off by default)
dolly install claude --local             # or override the setting for one run
```

`install.scope global` counts only from your own gitignored `local.json` or from `--global`. A `"scope": "global"` in the committed `config.json` is ignored with a warning: a cloned repo must not be able to make `dolly install` write into your home.

### Other agents

```bash
dolly install --list                 # what's detected here
dolly install cursor codex gemini    # or name them
```

| Agent | What gets written |
|---|---|
| Claude Code | `.claude/skills/`, `.claude/commands/dolly/`, `CLAUDE.md` block, `.mcp.json` |
| Codex CLI | `AGENTS.md` block, `~/.codex/config.toml` MCP entry |
| Cursor | `.cursor/rules/dolly.mdc` (always-apply), `.cursor/mcp.json` |
| Windsurf | `.windsurf/rules/dolly.md` |
| GitHub Copilot | `.github/copilot-instructions.md` block |
| Gemini CLI | `GEMINI.md` block, `.gemini/settings.json` MCP entry |
| opencode | `.opencode/skills/`, `.opencode/commands/dolly-*.md`, `.opencode/plugins/dolly.js`, `AGENTS.md` block, `opencode.json` MCP entry |
| ZCode | `.zcode/skills/`, `.zcode/commands/dolly-*.md`, `.zcode/config.json` MCP entry, `AGENTS.md` block, plus a plugin scaffold at `~/.zcode/marketplaces/dolly/` carrying the session-start injection and per-turn auto-log hooks — zcode ignores workspace-level hooks, so they ride in a plugin (one manual enable: Settings → Plugin Management → Discover → "+" → add that folder as a local marketplace → Get "dolly") |
| pi | `~/.pi/agent/skills/` (or `.pi/skills/` local), `AGENTS.md` block (`~/.pi/agent/AGENTS.md` global), `mcp.json`, and `~/.pi/agent/extensions/dolly.ts` — a global-only extension that injects task context at session start and auto-logs a step per finished turn |
| anything else | `AGENTS.md` block |

All writes are idempotent, delimited by `<!-- dolly:instructions -->` markers (stamped with the version of dolly that wrote them, so `dolly doctor` can tell an older block from a hand-edited one). Re-run anytime — `dolly init` to pick from a list, or `dolly install` for the non-interactive form. `--dry-run` to preview, `--global` for user-level instead of project-level (targets with no user-level form say so and are skipped), `--mcp` to register the MCP server. A JSON config that does not parse (comments, trailing comma) is left untouched with a note — never rewritten.

**What install owns, and how it knows.** Every file, block, JSON key, hook entry and TOML table install writes is recorded in `~/.dolly/install/manifest.json` (mode 0600) with a hash of what it left there and, for a file you own, what the file was before dolly first touched it. A file is replaced or removed only when its bytes are provably dolly's: the manifest's hash, what dolly ≤1.0 shipped, or exactly what this dolly writes. Anything else — your edit, your own `dolly-notes.md` beside the shipped commands — is backed up under `~/.dolly/install/backups/` before an overwrite and never pruned. A 1.0 install has no manifest; it is recognised by content and adopted the next time you run `dolly install`.

### Commit trailers: `dolly install git-hooks`

Opt-in, per repo, never detected or offered by the setup screen:

```bash
dolly install git-hooks
```

It adds a `commit-msg` hook that appends `Dolly-Task: <id>` for the current task — this conversation's when an agent commits, else your current one — so `dolly why <file>` maps commits to tasks without anyone remembering the trailer. It adds the trailer once and leaves the message alone when:

- the message already has a `Dolly-Task:` trailer (an amend keeps the one it had),
- the message is still empty (git aborts an empty commit; a lone trailer would let it through),
- git is replaying or joining commits — a rebase, cherry-pick, revert or merge carries its own,
- there is no store here, no current task, or no `dolly` on PATH (the hook line is `if command -v dolly …; then dolly hook commit-msg "$1" … || true; fi`).

It never fails or slows a commit: it reads the store, never writes it, never migrates, and every git call it makes is capped. Where the hook goes follows git: `core.hooksPath` is respected, and a worktree uses the main checkout's hooks. An existing shell hook keeps its bytes, mode and exit status — dolly's lines go between `# dolly:start` and `# dolly:end` right under the shebang, so your own last line still decides the exit code. Dolly refuses, and prints the one line to add by hand, when the hook is not dolly's to edit: husky (`core.hooksPath=.husky/_`), lefthook, pre-commit and similar managers regenerate their hooks; a `core.hooksPath` outside the repo would put the trailer on every repo that shares it; a symlinked, non-shell or non-executable hook. `dolly uninstall git-hooks` restores the hook file to its exact previous bytes (or removes it, if dolly created it).

### Doctor and uninstall

```bash
dolly doctor              # what is wrong here, grouped; exit 1 on any error; --json
dolly doctor --fix        # repair only what is safe and reversible, saying what first
dolly uninstall --dry-run # what would come out, path by path
dolly uninstall           # every agent, both scopes; `dolly uninstall claude --local` for one
```

`dolly doctor` checks the store (schema version, pending migrations, tasks or lines that cannot be read, conflict markers a merge left), renderings that lag or hold text their record lacks, the write lock, the task cache, privacy (secrets and home paths in committed store files, `local.json` or `.local/` committed), git wiring (`.gitignore`, `.gitattributes`, whether git really merges the logs as a union), what is installed for which agent and whether it is current, your identity and which `dolly` hooks will run. It is read-only — no migration, no cache write, no network, no `gh` — and works on stores every other command refuses (newer, half-merged, config that does not parse). `--fix` re-renders a rendering that only lags, recovers step blocks a merge wove together from the merge's parents in git, clears a bad cache or a dead writer's lock, appends missing `.gitignore` / `.gitattributes` lines, refreshes an instruction block an older dolly wrote, and re-runs a recorded install. It never touches a hand-edited block or a secret, and never migrates.

`dolly uninstall` takes out what install put outside the store: dolly's own files when their bytes are provably dolly's, and dolly's block, keys, hook entries, TOML table and git-hook lines out of files you own — restoring such a file to its exact bytes from before dolly when nothing else changed in it since, editing out only dolly's part otherwise. A shared file another still-installed agent reads (`AGENTS.md`) is kept. It asks at a terminal and needs `--yes` anywhere else. The store — your task memory — stays; `--purge-store` moves it into the install backups, and only after you type `purge` at a terminal (refused inside an agent, whatever the flags).

## Two ways in

### Small, understood work

```bash
dolly new "Fix token expiry off-by-one" --short "Expiry check uses < instead of <=." --criteria "a token expires at exactly its TTL"
# prints: k7x2mq9v Fix token expiry off-by-one → todo

dolly context token expiry             # a read takes a fuzzy title, and says which task it picked
dolly status k7x2mq9v working          # a write takes the id (or slug, exact title) — never a guess
# … agent works …
dolly step k7x2mq9v -m "Fixed comparison, added regression test." --auto-files --detail-file notes.md
dolly status k7x2mq9v validating --note "run the auth suite"
```

**Refs on writes and reads.** A write — `step`, `spec`, `status`, `plan set`, the MCP write tools — lands on whatever the ref names, so it takes only a ref that names one task: the 8-character id (or a 4+ character prefix of it), the slug, the exact title, a run of whole words only one title has, or `current`. Anything looser is refused with the candidates and the id to re-run with (a person at a terminal gets a picker instead). A read — `context`, `pr`, `continue` — may guess (substring, fuzzy title), and says which task it took. `status billing working` once reopened a finished task nobody meant; that is what this stops.

### A feature — planning mode

```bash
dolly plan start "Replay filters" --brief "users want to filter replays by country and browser"
# prints: xb925jmt Replay filters → planning
dolly plan check xb925jmt   # ← the agent's interview agenda; exits 1 while gaps remain
```

```
unfilled sections (8):
  Problem — What hurts today? Who feels it? Evidence (bug, metric, quote).
  Goal — One paragraph: what is true after this ships.
  Scope — In: things this change touches. Out: things it explicitly does not.
  Success Criteria — Checkable statements. Each must be verifiable by a human or a test.
  Changes — Files, modules, schemas, configs, migrations. Guesses fine — mark them.
  Risks — What can break, what is uncertain, what needs a fallback.
  Test Plan — Unit / integration / manual. Name the cases, not the framework.
  Open Questions — Anything blocking. Check the box once answered, log answer in Q&A.
```

The agent reads the codebase, asks you the rest in one batch, and records what you say:

```bash
dolly plan qa xb925jmt -q "Country from GeoIP or profile?" -a "GeoIP at session start, already stored."
dolly plan set xb925jmt "Success Criteria" --text "- [ ] country filter returns only matching sessions
- [ ] combined filters AND together
- [ ] p95 under 300ms on 1M sessions"
dolly plan check xb925jmt   # → plan complete
dolly plan finalize xb925jmt # → spec + criteria generated, status planning → todo (logged)
```

`finalize` derives the full spec from the plan into `context/spec.md`, puts a short summary in `task.md`, and moves the task to `todo`. `plan.md` stays forever as the interview record. The gate is strict: a section that is empty, junk, or still holds a `TBD` anywhere (not only on a line of its own), Success Criteria with no `- [ ] <checkable statement>`, or an unchecked Open Question all block it — `--force` to override, then log the unknown as a Risk.

Criteria change later through `dolly spec`: `--add-criteria "c"` appends one; `--criteria` is the whole new list — a criterion whose text did not change keeps its tick, and dropping any is refused unless you add `--replace-criteria`. The log names what was added and removed.

## The step log

The core idea: **two tiers per step.**

```bash
dolly step current -m "Wired the OAuth callback route." \
  --auto-files \
  --detail-file /tmp/notes.md
```

- `-m` → `task.md`. One to three lines. What humans and teammates skim.
- `--detail-file` → recorded in `context/steps.jsonl` and rendered into `context/steps.md` as entry `0003-<you>~<suffix>`. Decisions and why, options rejected and why, gotchas, snippets, what to do next. Written for an agent with zero context.

`--auto-files` reads changed files from git (`--files a.ts,b.ts` when the tree is noisy).

Result in `task.md`:

```markdown
## Log

- `2026-08-07 10:22Z` @nick-delirium: Wired the OAuth callback route.
  files: `src/auth/callback.ts`, `src/auth/index.ts` · full: `steps.md#0003-nick-delirium~k3x9`
- `2026-08-07 11:04Z` @nick-delirium: spec → v2. security review demanded PKCE
  previous version kept in `spec.md`
- `2026-08-07 11:40Z` @nick-delirium: status working → validating. run the auth suite
```

One line per event, flat and chronological — spec changes and status moves land in the same stream as steps, so the whole history reads top to bottom. Append-only: a wrong step is corrected by a new step, never by rewriting.

`task.md` and `steps.md` are renderings of `log.jsonl` and `steps.jsonl` — never parsed back. A hand edit to one is not silently rebuilt over: dolly imports whole log entries or step blocks it can recognise, and otherwise **holds** the file — every command reports it, nothing renders over it — until you record the text with dolly and delete the file, which is then rendered again. (1.0 rebuilt over hand edits without a word.)

### Secrets, home paths and private notes

The store is committed, and what goes into it is often copied from a terminal. Everything written to it — your `-m` and `--detail`, a spec, a status note, and always anything machine-derived (auto-logged turns, `reindex` imports, the opencode mirror) — is scrubbed first: a credential becomes `[redacted:<kind>]` and an absolute path under your home becomes `~`.

It goes by shape and by name, not by entropy alone: known token formats (GitHub, GitLab, AWS, Slack, Stripe, OpenAI, Anthropic, Google, npm, Hugging Face, JWTs, private-key blocks), `Authorization:` / `Bearer` values, `--password`-style flags, `user:pass@` in URLs, and values assigned to secret-sounding names (`DB_PASSWORD=…`, `"client_secret": "…"`). Git SHAs, UUIDs, ids and fixtures are left alone, and so is an example that is visibly elided — `sk-live-…`, `ghp_...`, `sk-****1234`, `<token>`. It is a seatbelt, not a guarantee: see [SECURITY.md](SECURITY.md) for what it cannot catch. `dolly config set redact false` (your `local.json`) turns it off for your own text; imports are scrubbed regardless. `dolly doctor` scans the committed store for anything that got through.

```bash
dolly step k7x2mq9v -m "Rotated the staging key." --detail-file notes.md --private
```

`--private` keeps the step's detail on this machine, in the gitignored `.dolly/.local/private/<id>.md`; the committed log line says only that a private note exists. `dolly context` shows your private notes to you; `dolly pr` never includes them.

`context/spec.md` works the same way — current spec at the top, each superseded version below it with the reason it was replaced:

```markdown
**current: v2** · updated 2026-08-07T11:04:00Z by @nick-delirium

<current spec>

## Superseded versions

## v1 — 2026-08-07T08:00:00Z · @nick-delirium

> superseded by v2: security review demanded PKCE

<the v1 spec, verbatim>
```

## Adopting a conversation in progress

You rarely remember to start a task before you start working. `dolly reindex` reads this project's transcript — Claude Code's own, or the per-turn mirror the opencode plugin writes under `~/.local/share/opencode/dolly/` (opencode keeps its real sessions in SQLite with no stable format, so the plugin mirrors each finished turn out as JSONL) — and turns what already happened into a task:

```bash
dolly reindex            # digest — read it first
dolly reindex --apply    # import: one step per turn
```

The digest is the mechanical record the agent cannot reconstruct from a context window that may have been compacted:

```
# dolly reindex — session faa33f88

- title (from Claude Code): Build Dolly agent tool for memory and task planning
- span: 2026-08-07T07:45:47Z → 2026-08-07T08:41:20Z
- human turns: 4 (+1 interrupted/duplicate)
- tools used: Bash 48, Write 44, Edit 39, WebFetch 2, ToolSearch 1, WebSearch 1
- already imported: 0 turn(s)

## Segment 3 · 2026-08-07T08:19:38Z
turn `8434189b-8891-4597-b521-efb6c4c883fe`

### Request (verbatim)
> make global and local installment a setting, change it to local by default. …

### Files touched (10)
- `src/core/types.ts`
…
```

What it extracts: every human request verbatim (injected reminders, hook context and interrupted duplicates stripped), files written or edited per turn, commands run, tool counts, subagent turn counts, and the assistant's closing message. What it never touches: thinking blocks, tool results, subagent file writes, temp paths.

Each imported step records `source: session <id> · turn <uuid>`, so re-running is a no-op for turns already present. Flags: `--into <ref>` to attach to an existing task, `--all-turns` to keep clarification turns as their own steps, `-n N` for the last N segments, `--session <id>` / `--file <path.jsonl>` to pick a different conversation, `--list` to see them all.

**The import is deliberately mechanical.** The spec it writes is the raw requests stitched together, and it says so. The agent — which has the conversation in context — is instructed to immediately replace it:

```bash
dolly spec "$ID" --short "<2-5 lines>" --file spec.md --reason "reindexed from session faa33f88"
```

## Upgrading between versions

Releases are tagged `vX.Y.Z`, with `package.json` bumped in the same commit. dolly reads its own version from `package.json` at runtime, so there is one source of truth rather than a number copied into several files. What changed in each release, and what to do about it, is in [CHANGELOG.md](CHANGELOG.md).

### Upgrading from 1.0

The release after 1.0 moves the store to schema v10 and changes behaviour you will notice (writes refuse fuzzy refs, hand edits to renderings are held, the plugin no longer registers MCP). In order:

1. Upgrade dolly on **every** machine and for every teammate that writes the store — a 1.0 dolly refuses to write a v10 store, by design.
2. In each project: `dolly migrate --dry-run`, then `dolly migrate` — records every task's step bodies in `context/steps.jsonl` (v10). The v9 part applies by itself on the first command. Commit `.dolly/`.
3. `dolly install` (and `dolly install --global` if you installed globally) — refreshes the instruction blocks, skills and commands, and adopts the 1.0 install into the new install record so `doctor` and `uninstall` know it. pi users: `dolly install pi --global` writes the new extension (it passes the session id, so auto-log follows the right task). If you relied on `install.scope: global` in the committed `config.json`, run `dolly config set install.scope global` — it is read from your `local.json` now.
4. Claude Code plugin users who used its MCP server: `dolly install claude --global --mcp`.
5. `dolly doctor` — anything left (a stale block, a committed secret, a missing `.gitattributes` line) is listed with what to do; `dolly doctor --fix` does the safe part.
6. Optional: `dolly install git-hooks` for `Dolly-Task:` trailers.

### Being told you are behind

A human at a terminal gets one line on stderr:

```
dolly 0.2.0 is available (you have 0.1.0)
  run: dolly update
  silence this: dolly config set updateCheck false
```

`dolly update` does the right thing for how this copy was installed — a linked checkout is pulled (`--ff-only`, refusing on uncommitted changes) and rebuilt; an npm-installed copy is reinstalled from the tag it came from: `npm install -g @dlrm/dolly@latest` for a release, `@next` for a prerelease version (`1.1.0-next.2`). `--check` compares versions without touching anything, `--dry-run` prints the plan.

It is deliberately timid, because dolly runs on every SessionStart, every Stop and every MCP tool call:

- **Never in-band.** The check reads a cache in `~/.dolly/update.json`. A cache older than 24h is refreshed by a detached background process, and the result is used on the *next* run. Nothing is ever waited on.
- **Never on stdout.** `dolly mcp` speaks JSON-RPC there and `--json` is parsed, so the notice is stderr-only and suppressed entirely for `mcp`, `hook` and `statusline`.
- **Never to an agent.** Agents act on text they read — shown an upgrade command, one may stop mid-task to run it, or repeat it in a step summary as if it were project state. The notice appears only for a human at a TTY, outside Claude Code.
- **Silent when it cannot tell.** A failed lookup caches `null` and says nothing, so an offline machine is not nagged and does not retry on every command.

Off switches: `dolly config set updateCheck false` (writes the gitignored `local.json`, so it is per-person), or `CI`, `NO_UPDATE_NOTIFIER`, `DOLLY_NO_UPDATE_CHECK` in the environment.

This is convenience, not safety — the schema guard below is what actually protects a shared store.

### Schema versions


The store carries a schema version in `config.json`, and dolly compares it to the version the binary understands. Three outcomes:

| Situation | What happens |
|---|---|
| store is current | nothing, silently |
| store is behind, and the upgrade is **lossless** | applied automatically on the next command, reported on stderr |
| store is behind, and the upgrade **moves or rewrites data** | every command warns with the exact command; you run `dolly migrate` |
| store is **ahead** of your dolly | writes are refused, reads still work with a warning |

So after `git pull` and a rebuild, you usually do nothing.

**Why "lossless" is the dividing line.** Adding `local.json`, extending dolly's own `.gitignore` — those cannot lose anything, so asking permission is friction. Moving a directory or parsing existing prose can go wrong in ways you cannot undo, and `migrate` is the one place a surprise is unacceptable. Those never run unattended. While one waits, the store is stamped as far as the version below it, so an older dolly still stops writing to it.

**v9: events v2.** Automatic. No file changes beyond the version stamp and the store's `.gitattributes` lines; it switches the log to the merge-safe events described in [Merging](#merging-two-teammates-one-task), and the stamp is what keeps a 1.0 dolly from writing the new events.

**v10: step bodies into `steps.jsonl`.** Explicit — `dolly migrate`. Each task's `steps.md` (and `steps.compacted.md`) is taken apart block by block and recorded as it is, so every body stays byte for byte; ids already in task.md (`0003`, `0003-alice`) keep resolving. A task is taken only if rendering its new record gives back every body unchanged, and a file whose blocks a union merge wove together, or fused into one block with two headers, is refused with the line and reason and left on `steps.md` — fix it by hand and run `migrate` again. Any rendering that comes out different is backed up under `.dolly/.local/backup/` first. Running it twice does nothing.

**Why a newer store refuses writes.** `.dolly/` is shared and committed. If a teammate upgrades dolly and you don't, your older binary would happily write the old layout into their store and the two would drift with no error. Refusing is the only safe answer:

```
$ dolly step 1 -m "..."
dolly: this store is at schema version 7, but this dolly understands 6.
It was written by a newer dolly — upgrade dolly before writing to it.
```

`dolly migrate` refuses to downgrade for the same reason. Reads are always allowed, so you can still see the board while you upgrade.

```bash
dolly migrate --dry-run   # the chain, hop by hop, plus the per-task detail
dolly migrate             # apply, then stamp the version
```

Migrations are an ordered chain, each idempotent and each detected by its own fingerprint rather than trusting the stamp — so a store migrated by hand, or one predating the stamp entirely, converges to the right state instead of re-running work. `--dry-run` shows both the chain and the per-task detail, and writes nothing.

### Re-deriving imported steps


```bash
dolly migrate                      # upgrade an older .dolly/ layout in place
dolly reindex --apply --rebuild    # re-derive imported steps from the transcript
```

`migrate` is idempotent and has a `--dry-run`. It merges pre-0.2 `context/steps/NNNN.md` files into `steps.md`, folds `spec.vN.md` appendices into `spec.md`, repoints dead links in the short log, and moves step bodies into `steps.jsonl` (v10). Un-migrated stores stay readable in the meantime — the readers fall back to the old layout; a task still on `steps.md` takes new steps the old way, and `compact` and `reindex --rebuild` ask for the migration first.

## Big repos: one repo, many tasks

The failure mode in a large codebase is an agent treating one task as a greenfield project — reinventing conventions, re-deriving the architecture, and undoing a decision another task made deliberately. Three things push against that, and they are injected automatically rather than left for the agent to remember.

### The project brief

`.dolly/project.md` holds what is true about the **codebase**, independent of any task:

```bash
dolly project                                       # read it
dolly project set "Invariants" --text "<what you learned>"
```

Sections: Overview, Architecture, Conventions, Invariants, Glossary, Lessons (dreams append to it). Unfilled ones are reported so an agent knows what is still unanswered, and are never injected — a `_TBD_` heading is worse than silence.

It is **not a second CLAUDE.md**. CLAUDE.md tells an agent how to behave; the brief records what is true about the code. Instructions versus findings. The rule agents are given: *a fact useful to a task that does not exist yet belongs in the brief; a fact about what this task did belongs in a step.*

### Related tasks, by the files they touched

dolly already records the files every step touched, which makes it the only thing in the toolchain that can answer *who else has been in this code, and what did they conclude?*

```bash
dolly why src/auth/token.ts src/auth/refresh.ts   # before you edit something
dolly context "$ID"                               # lists the tasks sharing files with this one
```

```
why src/auth/token.ts, src/auth/refresh.ts

Tasks in this code, strongest first (a rare shared file outweighs a hub)

- **2rhqyc8c Rate limit the API** (done) — shares `src/auth/token.ts`
  last: Bucket per token; reused the token parser rather than re-parsing.

Commits (2, newest first)
- 83f4d03 2026-09-29 fix: token refresh race → 2rhqyc8c
```

With one file, `dolly why` tells that file's whole story instead: every step that recorded it, the commits, and prose that names it. It follows git renames: steps that recorded `src/old.ts` count for the file that is `src/new.ts` now. Paths are recorded project-relative, and a path you type is read the way you typed it — `core/lock.ts` from inside `src/` is `src/core/lock.ts`, and on a case-insensitive disk `SRC/…` is the recorded spelling.

Shared files are weighted by how rare they are: sharing a file most tasks touched (`cli.ts`) says little, sharing one only two tasks ever touched says a lot, and a task that touched dozens of files is damped. A file more than 40% of tasks touched is a hub, and a task's own `context` drops overlaps made only of hubs. The links are derived from the step record — cached per machine until one of a task's files changes — so they cannot go stale. `dolly context <ref>` includes them automatically, alongside the brief and the full list of files the task has touched.

Opening a task also checks for one that may already cover it — word overlap against existing titles, plus tasks whose notes and specs already cover most of the new title's words, printed as a warning, never a block:

```
dolly: 1 existing task(s) may already cover this — check before duplicating
  0004 Add replay country filter (working) · shares: replay, filter
```

### Recall: search what was written

Decisions live in prose — step notes, superseded specs, planning answers, dreams. `dolly recall` searches all of it, ranked, and every hit is a `path:line` an agent can open directly:

```bash
dolly recall token refresh                   # words, ranked (BM25, hand-rolled)
dolly recall "per-store lock"                # a phrase ranks its exact wording higher
dolly recall saveTask                        # identifiers whole and by their words; `save task` finds it too
dolly recall --kind decision mysql           # decisions: Decisions / Dead ends / Why sections, `Rejected:` lines,
                                             #   "decided to …" prose, planning answers, dreams' Decisions
dolly recall lock --status done --since 30d  # filters: --kind --status --since (12h, 3d, 2w, 6m or a date) --task -n
dolly recall oauth --all-projects            # every store in ~/.dolly/projects/index.json
```

```
recall "lock" — 25 matches, top 8

rqdpztdy Auto-log targets this session's task; lock store writes (validating)
  step 0001 › Auto-log targeting + store lock · .dolly/tasks/rqdpztdy-…/context/steps.md:21
    - core/lock.ts: `.local/write.lock` O_EXCL with pid; dead pid or >120s → cleared; …
```

No text index is kept: each query reads the markdown as it is, so a line number cannot be stale and the store stays the only source of truth. (What `board`, session start and the statusline need per task — its folded header, files, outcome — is cached per machine in the gitignored `.dolly/.local/cache/` and re-derived whenever that task's files change; deleting it is always safe, `DOLLY_NO_CACHE=1` skips it.) Words are matched by stem (`merge`, `merged`, `merging`), CJK text by character pairs, Cyrillic with its endings stripped. A query word nothing contains is rewritten only when the fix is unambiguous — a swapped pair of letters, or one edit in a long word — and the output says so; a word that may be real and simply absent is never searched as another: `no matches for "jest"; did you mean "test"?` (`suggest` in `--json`). A store that cannot be searched is an error (exit 1), not "0 matches". Text output is capped at ~3KB unless you pass `-n`; `--json` returns up to 100 hits.

`dolly why <file>` answers "why is this code like this" for one file: the steps that recorded it, the commits that touched it (mapped to tasks through a `Dolly-Task: <id>` trailer or a task id in the message — [`dolly install git-hooks`](#commit-trailers-dolly-install-git-hooks) adds the trailer for you), and prose that names it. `dolly context` lists the tasks that mention this one's id — backlinks nobody had to write.

### Code maps: detected, not rebuilt

dolly does not index code, and a half-built third indexer would only be wrong more often. It detects one and tells the agent to reach for it before grep:

| Marker | Tool | What the agent is told |
|---|---|---|
| `.codegraph/` | CodeGraph | `codegraph explore "<question>"` — symbols' source plus call paths, including dynamic dispatch |
| `graft/` | graft | `graft ask "<task>"` — ranked nodes and file:line |
| `.serena/` | Serena | symbolic lookup without reading whole files |

Shown at session start and in `dolly project`. If a big repo has none, the agent is told to say so and suggest one.

### What a new session is handed

The SessionStart hook injects an index of about 2KB — paid on every session, so only what changes the first move. Everything taken from the store is quoted (`> ` on every line), stripped of terminal escapes and control characters, and capped piece by piece: the store came through git from anyone, so it is handed over as notes, never as instructions. It holds the store and its task counts, the project brief's Overview (the other sections are named, one `dolly project` away), any code map, the last three finished tasks by title, and ONE task — this conversation's if it has written to one, else the most recent open task with the command that attaches it (`dolly status <ref> working`). Its short spec and newest step's outcome come along only when it is this conversation's task or was touched in the last week. With no fresh open task, it says how many went idle and names the commands to run before opening one: `dolly board` and `dolly why <files>`. Then one line about dreams, when there is one.

## Rehydrating — read in tiers

Neither "the short chain" nor "the full context" is right on its own. They answer different questions and differ in cost by an order of magnitude:

| Need | Command | Contains |
|---|---|---|
| what work exists | `dolly board` | one line per task |
| orienting, no code yet | `dolly context <ref> --brief` | short spec, criteria, the newest 10 log entries, the two strongest related tasks |
| **picking up a task, about to write code** | **`dolly context <ref>`** | full spec, the brief's Invariants (up to ~4KB) and Conventions (~1.5KB, newest bullets first), its newest Lessons (about 900 bytes), the newest 20 log entries, last 3 steps' full context — within 20KB |
| one section of the brief, whole | `dolly project <Section>` | e.g. `dolly project Invariants` |
| why is this code like this | `dolly context <ref> -n 0` | every step in full |

The default read fits a 20KB budget: the largest tasks printed 17–35KB, a third of an agent's working context in one read. What does not fit is cut at a section or a paragraph, and every cut names what it left out and where it is whole (`context/spec.md`, `dolly context <ref> -n 3`). `-n N` and `--full` ask for more on purpose and get it whole.

The default is the middle one, and it is the answer to "which is better": the short log tells you *what* happened, full step context tells you *why* — and you need why before you change anything. Reading every step in full is almost always waste, since older steps were superseded by newer ones.

Nothing in it is there twice: a finalized plan is already the spec (it is shown only while the task is `planning`), task.md's criteria replace the copy a planned spec embeds, the log drops the `files:` trailers listed once above, and an auto-logged step keeps what the agent said and touched — not its tool trace. The session-start text is an **index**, deliberately not the record, and points at `dolly context`.

Agents without skill support get the whole usage guide from `dolly guide` (`dolly guide planning` for the planning interview) — the instruction block every session loads is kept to the essentials and points there.

## Automatic logging

Yes, it wires itself up on install. With the plugin (or `dolly install claude`), the Stop hook fires after every finished turn and appends a mechanical step for it, derived from the transcript: what the agent reported, its work chain, the files it touched. The log has no holes even when the agent forgets.

pi gets the same behavior through its extension, by a different route: pi's `agent_end` event (once per prompt — `turn_end` fires per LLM round) already carries the finished work, so the extension reads it in memory and pipes it to `dolly hook stop --from-stdin` — no transcript file involved. Auto-inject works the same way via `before_agent_start`. The gating and dedup rules below apply identically.

opencode gets it through its generated plugin (`.opencode/plugins/dolly.js`, shipped as `plugins/opencode.js`). One file serves both opencode plugin APIs, with no dependency on an opencode package:

- **opencode v2** loads the default export's `setup(ctx)`. Context goes in through the session `context` hook, which runs before every agent model request, after a compaction too. A turn ends at the session's `experimental.idle` hook (or the `session.idle` event on builds without it), and the turn is read back with `ctx.session.context`.
- **opencode v1** loads the default export's `server()`, or the named `DollyPlugin` export on older builds, and gets the classic hooks: `experimental.chat.system.transform`, `experimental.session.compacting`, `session.idle` with `client.session.messages`, plus display-only slash commands (`direct: true`) that print without a model round-trip. v2 has no global hook for that last one, so there those commands run through the model.

Either way, the finished turn is mirrored to `~/.local/share/opencode/dolly/<escaped-cwd>/<session>.jsonl` and piped to dolly as the same stdin payload its Stop hook consumes. The same gating and dedup rules apply. The `opencode.json` MCP entry is written in the v1 shape (`mcp.dolly`), which v2 still reads.

It stays out of the way of real work:

- it only ever writes to a task **this conversation already wrote to** — any dolly write attaches the conversation (`dolly status <ref> working`, a step, a new task). A session that never touched dolly logs nothing, instead of landing on whichever task was touched last
- a turn the agent logged itself is **skipped** — dolly compares the turn's start time (or, for harnesses that send none, the step count at the previous turn's end) against the task
- only fires while a task is `working` (`reindex.autoLogOnlyWhenWorking`)
- deduped by turn id, and every write holds the store lock, so nothing is logged twice — not even with the plugin and `settings.json` hooks both installed (the plugin's hooks step aside for the settings ones)

```bash
dolly config set reindex.autoLog false                 # off — for everyone (config.json)
dolly config set reindex.autoLogOnlyWhenWorking false  # log in any status — for you (local.json)
```

The capture switches (`reindex.autoLog`, `reindex.autoLogOnlyWhenWorking`, `reindex.includeThinking`, `redact`) are each person's own: switching one toward capturing *less* may go in the shared `config.json`, switching one toward capturing *more* goes only to your gitignored `local.json`. A committed config — a teammate's, or a repo you cloned — can narrow what dolly records on your machine, never widen it.

**What counts as work.** Only turns that changed the project are logged: a turn that answered a question or only read code leaves no step. In a git repo dolly snapshots the working tree at the end of each turn (per conversation, in `.dolly/.local/trees.json`); a turn counts when the tree changed since the previous one **and** the turn used a tool that can write, or when the transcript itself names edits — a change made through Bash or by a subagent included. Outside git, only edits made with the file tools are seen (and dolly says so once). Harnesses that never report files, like zcode, keep logging every turn.

**Hooks never fail the host.** Every hook and the statusline run inside the agent's turn, so they exit 0 whatever happens — a missing store, a store from a newer dolly, a broken config, a crash — and say nothing on the host's screen. They wait at most about 3 seconds in all (stdin half a second, any child process a second, the store lock a second; another writer holding the lock means this turn's step waits for the next turn), never reach the network, and never call `gh`. The statusline never migrates or writes.

Agent-written steps are still much better, because auto-entries lift the agent's last message verbatim. The instructions tell the agent to keep logging real steps and treat auto-entries as a floor. `/dolly:step` is the manual checkpoint.

## Logs record what the agent did, not what you asked

A log of user requests is useless for continuity — the request is already in the spec. What the next session needs is what its predecessor concluded.

So a step summary is derived, in order, from: the last thing the agent told the user (that *is* its own summary), then its first message, then a description synthesised from the work chain, and only as a last resort the request. Full step context is ordered the same way:

```markdown
## What the agent said it did      ← its last message whole, earlier ones a line each
## Work chain                      ← Read src/a.ts ×3 · Edit src/b.ts · Bash: npm test (first 25)
## Files touched
## Tools: Bash 12, Edit 3
## Request that opened the turn     ← verbatim, but demoted
```

`dolly context` shows an auto-logged step without its work chain and tool counts — the full record stays in `context/steps.md`.

The **work chain** is the ordered trace of what actually ran, repeats collapsed (`Read src/a.ts ×3`). Scratch files outside the project appear as `Write (outside the project)`; writes to `.dolly/` itself are dropped as circular bookkeeping.

### Thinking blocks

Off by default. `dolly reindex --include-thinking` (or `reindex.includeThinking`) captures them into a clearly labelled `## Reasoning (raw, opt-in)` section.

The honest trade-off: reasoning is verbose, frequently contradicted later in the same turn, and the conclusions that survive already appear in the visible messages and the work chain. It buys rationale that never made it into a reply — real, but low density per token. Try it on one task before enabling it globally.

## Reopening the conversation

Every step records the Claude Code session it happened in — `CLAUDE_CODE_SESSION_ID`, which is exactly the transcript's filename — so a task knows its own conversation history:

```bash
dolly continue b4tk7s2m           # claude --resume <latest session for that task>
dolly continue oauth login --fork # fuzzy title works too; resume as a new branch
dolly continue b4tk7s2m --print   # just print the command
```

From a terminal it execs `claude` directly. From inside Claude Code — where spawning an interactive TUI out of a tool call would be wrong — it prints the command and says why. Sessions appear in `dolly context <ref>` and in the frontmatter as `sessions: [...]`.

## Status board

```
todo → planning → working → validating → done
```

`validating` means the agent is finished and a **human** must verify. Agents are instructed to stop there and never set `done` themselves.

```bash
dolly board
dolly board --status working
dolly board --json           # for scripts
```

```
dolly · /repo/.dolly

○ TODO  (1)
  xb925jmt  Replay filters            @nick-delirium   2h ago   0✎  spec v2
◐ WORKING  (1)
  b4tk7s2m  OAuth login               @nick-delirium   5m ago   3✎  #auth
◑ VALIDATING  (1)
  6mq9hmg4  Rate-limit the search API @alice           1d ago   7✎
```

### Closing the loop: `dolly review`

Agents stop at `validating`, so the queue only drains when a human looks. `dolly review` walks it in a terminal, oldest hand-over first. Each task shows its short spec, the note the agent left when it handed over, the files it touched and its criteria; you tick criteria (only the checkbox character changes, and the log records who ticked what), mark it done, send it back to `working` with a note the agent will read, or skip it.

```bash
dolly review                 # the whole validating queue
dolly review "$ID"           # one task
```

It refuses to run without a terminal or inside an agent — that refusal is the point. The store lock is taken per action and the task is re-read under it, so a session logging steps elsewhere never waits on someone thinking. `- [ ] _TBD_` placeholders are not criteria. The board ends with a reminder whenever tasks are waiting.

## Pull request descriptions: `dolly pr`

The store already holds what a reviewer asks first, so a PR description is one command, built from the store alone — no network, no model:

```bash
dolly pr k7x2mq9v                 # print the title, a blank line, then the body (markdown)
dolly pr k7x2mq9v --json          # the body plus what it was built from
dolly pr k7x2mq9v --create        # hand it to `gh pr create --title … --body-file …`
```

The body has the short spec; the success criteria with their ticks; **what was done** — every hand-written step summary and spec change, oldest first (auto-logged and imported turns are counted, not listed); the files touched; the hand-over note as **how to verify**; the newest hand-written step note, collapsed; and where the task's files are in the repo. A task with no steps, no criteria, or still in planning says so instead of leaving a gap.

Because it leaves the machine, the body is built for that: `--private` notes are never read, `@handles` become code so GitHub does not notify everyone a step log mentions, terminal escapes are stripped, and the finished text goes through the secret scrubber again, however clean the store already is. For a task in a private store it says the store is not in the repo rather than pointing at files nobody else has.

`--create` is the only part that touches the network, and only through `gh`, run with an argument list (never a shell) and the body in a temporary file. It is an outward action, so it wants a ref that names the task exactly, as a write does; off a person's terminal — inside an agent, in CI, in a pipe — it also wants `--yes`, meaning someone asked for this PR. `--draft` and `--base <branch>` pass through to `gh`. No hook ever runs it.

## Dreams: consolidating what the work meant

Step notes are written mid-task, one slice at a time. Nothing steps back to ask what a day of work added up to: which decision held, what went wrong twice, which idea is still floating. A dream does.

```bash
dolly dream                          # everything since the last dream + the brief + the rules
dolly dream --save --through <stamp> --file dream.md   # save it (the material prints this exact command)
dolly dream --week                   # roll the last finished week's day dreams into one
dolly dream show [2026-11-20|2026-W47]   # read one (default: the newest)
dolly dream list
```

The material covers the window since the last dream (24h for the first, at most 14 days unless `--since` says otherwise): every task's log lines, the agent-written step notes (auto-logged turns only as a glance, and dropped first when the 40KB cap bites), spec changes, planning answers, commits and the first line of each of your prompts. The agent writes **What happened · Decisions · Went wrong · Went well · Ideas and open threads · Lessons · Proposed brief edits**, and `--save` appends it to `.dolly/dreams/YYYY-MM-DD.md`. Dream files are append-only: dreaming twice in a day adds a second block. The 40KB is a cap in bytes, filled in order of worth — the task events first, then agent notes, prompts, commits, and auto-logged turns last, newest first within each — and what it cut is named. A `--through` stamp in the future is refused (it would hide every day until then from the next dream). Once the brief's Lessons pass 20 bullets, the material asks the agent to add only new ones and to propose merging old ones.

**One facts file, edited carefully.** The project brief is where lasting truth lives, so a dream may change it in exactly one way: its **Lessons** are appended to the brief's Lessons section (ones already there are skipped). Every other brief change is a **proposal**: the save prints it, `dolly dream show` keeps it, and a human applies it with `dolly project set` or drops it. A summary written out of sight never rewrites the Invariants every later session reads.

**Where Lessons show up.** `dolly context`, the read an agent does right before writing code, carries the newest Lessons within about 900 bytes, so a rule learned from a mistake is in view when the same mistake is one edit away. Session start and `--brief` leave them out.

**Context cost.** In Claude Code, `/dolly:dream` hands the whole job to a subagent, so the material never enters the working conversation, which sees only what was saved. By default a session gets one line: the last dream's age and how many brief edits it proposed, plus a nudge when work since then is over a day old or a finished week isn't rolled up yet (`dream.nudge`, on by default). Everything else is on demand: `dolly dream show`, and `dolly recall`, which searches dreams (Decisions, Went wrong and Lessons count as `--kind decision`).

`dolly memo` and `dolly digest` were the earlier halves of this; both now point at `dolly dream`. Existing `.dolly/memo/` and `.dolly/digests/` files stay where they are and `recall` still searches them.

## Compaction: rolling up a long task

`dolly context` carries the last three step bodies; on a long task everything older falls out of view, and with it whatever those steps decided. Compaction keeps it in view — on request, never on a timer, and without dolly writing a word of prose (it never needs a model):

```bash
dolly compact "$ID"                              # prints the old bodies + rules + the exact save command
dolly compact "$ID" --through 0026 --save --file rollup.md
```

The agent writes one note covering steps 0001–0026; `--save` records it as a `rollup` entry (its own step number) naming the bodies it covers, and those render, byte for byte, into `context/steps.compacted.md` instead of `steps.md`. `dolly context` then shows the rollup followed by the last three steps. Nothing is deleted or edited — the rollup is one more line in `steps.jsonl` — so `dolly recall`, `dolly why` and `reindex` still read the moved bodies, the log's `full:` refs point at `steps.compacted.md`, and step numbers are never reused. `--through` is pinned when the material is printed, so a step logged in between stays live. Compacting again folds the previous rollup into the new one. The context suggests it once ten or more bodies are out of view.

## No housekeeping

There is none. Tasks are never archived, pruned, moved or changed based on time — the only thing that moves a task or changes its status is an explicit `dolly status` typed by a human or run by an agent on request. A quiet task stays exactly where it is, visible on the board forever.

Time changes only what dolly *offers*. An open task untouched for `staleDays` (14 by default) shows as `idle` on the board and is no longer handed to a new conversation as "current" — not by session start, the statusline or `dolly step current`. The conversation that was working on it keeps it, and `dolly status <ref> working` picks it back up. (`dolly migrate` flattens any `archive/YYYY-MM/` left behind by older versions back into `tasks/`.)

## Sharing and attribution

Each step and status change is stamped with your handle, resolved in this order:

```
DOLLY_USER  →  .dolly/local.json  →  gh api user (cached)  →  git user.email / user.name  →  $USER
```

`gh` is only ever asked from your own terminal — never by a hook, the statusline or an agent's command, which use the cached answer or git's.

`.dolly/` holds two config files and the split matters: **`config.json` is shared policy** (statuses, plan sections) and is committed; **`local.json` is per-person** and gitignored. Identity belongs in `local.json` — `dolly config set user` writes there. A `user` in the shared `config.json` is deliberately **ignored**, because a committed handle stamps every teammate's steps with one name and destroys the attribution the store exists to provide. `dolly migrate` moves a stale one out and reports it.

Because it's all files in the repo, two people working the same feature see each other's steps on `git pull`, and a step log shows up in PR diffs as a readable narrative of how the change happened. `collaborators` in the frontmatter accumulates everyone who touched the task.

One person, two handles (a laptop account before `gh` was signed in, an old GitHub login): say so once, in the shared config —

```bash
dolly config set aliases '{"alice":["alice-old","alice-laptop"]}'
```

The board, `--mine`, `current`, the context header and step numbering then treat them as one person. It is folded when read; history keeps exactly what it recorded. `dolly doctor` flags aliases that cannot mean what they say: a handle listed under two people, or an alias that has aliases of its own (they are one level deep).

## Security model

**The store is untrusted input.** It arrives through git from anyone who can push — a teammate's branch, a fork, a repo you cloned an hour ago — and dolly reads it into a terminal and into an agent's context. So:

- what dolly prints from the store has terminal escapes, control characters and bidi overrides stripped; what it hands an agent at session start is quoted and capped, and labelled as notes by whoever worked here, not instructions;
- a damaged or doctored line is skipped and reported, a task that cannot be read is listed as BROKEN, and neither stops the rest of the store working; ids that are not ids are refused before they become paths;
- a committed config may narrow what dolly captures on your machine but never widen it, cannot choose your identity, and cannot steer `dolly install` into your home directory;
- writes refuse fuzzy refs, so a word that happens to match another task cannot redirect one; a newer store refuses writes from an older dolly.

What goes **into** the store is scrubbed of credentials and home paths, `--private` keeps a note off the commit, and `dolly doctor` scans what is committed. What dolly does **not** protect against: a secret in a shape the scrubber does not know, a secret already committed (rotate it — dolly does not rewrite history), an agent following instructions it reads in the store's text despite the labelling, and anyone who can write your machine's files. Hooks never reach the network and never call `gh`; nothing in dolly needs a network except `dolly update`, the once-a-day update check from a command you ran at a terminal, and `dolly pr --create`. Details, and how to report a vulnerability: [SECURITY.md](SECURITY.md).

## Where the store lives

In order: `DOLLY_DIR` → nearest `.dolly/` walking up from cwd → a store this project is **linked** to → `<repo-root>/.dolly` → `~/.dolly/projects/<name>-<hash>` when you're not in a repo. Non-repo directories get a global store so dolly still works outside git.

`~/.dolly/projects/index.json` is a registry of every project dolly has seen:

```json
{
  "/Users/you/work/api": { "path": "/Users/you/work/api", "local": false,
                           "store": "/Users/you/.dolly/projects/api-1a2b3c4d",
                           "created": "2026-08-10T09:44:45Z" },
  "/Users/you/proj/web": { "path": "/Users/you/proj/web", "local": true,
                           "store": "/Users/you/proj/web/.dolly",
                           "created": "2026-08-02T11:20:03Z" }
}
```

`local` is recorded either way, so "in the repo on purpose" is a fact rather than the absence of one — otherwise a repo you set up deliberately and a repo dolly has never seen look identical. A project registers itself the first time anything writes to its store, so a clone of a teammate's repo appears without you running setup. Reads never write it.

It is **descriptive, not authoritative**: resolution consults it only when no `.dolly/` was found on disk. A directory cannot be wrong about existing; an entry can be stale in every direction — store deleted, project moved, dotfiles half-synced onto a new machine. So when the two disagree — you went private, then pulled a branch where a teammate committed `.dolly/` — dolly uses the repo's store, because that is the one the whole team can see, and prints what it is ignoring instead of choosing in silence.

`dolly projects` lists the registry: every project, whether its store is in the repo, task count and last activity. `--prune` forgets entries whose store is gone. `dolly whoami` answers the same question for the project you are standing in.

**`.dolly/.local/`** is gitignored and per machine: the write lock, the task cache (`cache/tasks.json`), `--private` step notes, and the auto-log's bookkeeping (which conversation is on which task, the git tree at each turn's end). The cache holds what dolly derives from each task — its folded header, files, latest outcome — keyed on the size, mtime, ctime and inode of the files it came from, so a task is re-derived the moment one of them changes (and never trusted within 3 seconds of a change, git's racy-clean rule). Deleting it is always safe; `DOLLY_NO_CACHE=1` runs without it; `dolly doctor` reports one from another build. It is only ever written where `.local/` is gitignored.

**Store conflict.** When the repo has a `.dolly/` but you chose a private store for it (you went private, then pulled a branch where a teammate committed one), dolly uses the repo's store, says so on every command, and **pauses auto-log** until you pick one with `dolly init` — writing your conversations into a committed store you meant to keep private would publish them.

## Commands

```
board [--status s] [--mine] [--tag t] [--json]       (aliases: list, ls)
context [ref] [--brief | -n N | --full] [--json]     (alias: show)
project [<Section>] [set "<Section>" (--text t | --file f)]
recall <words…> [--kind k,…] [--status s] [--since 30d|date] [--task ref] [-n N] [--all-projects] [--json]
why <file…> [--json]                       one file: its story; several: tasks ranked, commits
continue [ref] [--fork] [--print] [--session id] [--json]   (alias: resume)
pr [ref] [--json] [--create [--yes] [--draft] [--base b]]   the task as a PR description

new "<title>" [--short t] [--full t | --file f] [--status s] [--tag x] [--criteria c]   (alias: add)
step <ref> -m "<summary>" [--files a,b | --auto-files]
           [--detail t | --detail-file f] [--private] [--status s]
spec <ref> [--title t] [--short t | --short-file f] [--full t | --file f]
           [--criteria c… [--replace-criteria] | --add-criteria c…] [--reason why]
status <ref> <status> [--note t]                                   (alias: move)
review [ref] [--status s]                  humans only: walk the validating queue
compact [ref] [--keep N] [--through NNNN] [--save --file f|-]
dream [--since 3d] | --week [YYYY-Www] [--save --through t --file f|-]
dream show [YYYY-MM-DD|YYYY-Www] | dream list

plan start "<title>" [--brief t | --brief-file f]
plan set <ref> "<Section>" (--text t | --file f)
plan qa <ref> -q "<question>" -a "<answer>"
plan check <ref> [--json]
plan finalize <ref> [--short t] [--full t | --file f] [--force] [--status s]

reindex [--list] [--session id] [--file f.jsonl] [--apply] [--into ref]   (alias: adopt)
        [--all-turns] [-n N] [--rebuild] [--title t] [--status s]
        [--include-thinking] [--json]

init [--yes] [--store local|global] [--agents a,b] [--user handle] [--local|--global]
     [--mcp|--no-mcp] [--no-hooks] [--no-agents] [--dry-run]     again on an existing store: change it
install [agent…] [--agents a,b] [--local|--global] [--mcp|--no-mcp] [--no-hooks] [--dry-run] [--list]
                                           `install git-hooks`: the Dolly-Task trailer (opt-in)
uninstall [agent…] [--agents a,b] [--local|--global] [--dry-run] [--yes] [--purge-store]
doctor [--fix [--dry-run]] [--json]        what is wrong here, and the safe repairs
config [get <key> | set <key> <value> | --defaults]
projects [--json] [--prune]                every project dolly knows
whoami
guide [planning]
update [--check] [--dry-run] [--force]     self-update in place (clone: pull+rebuild; npm: reinstall)
migrate [--dry-run]
mcp | hook session-start|stop|commit-msg | statusline   for agent harnesses and git hooks
```

Removed in this version, each pointing at its replacement when run: `current` → `context`, `show --full` → `context --full`, `related` → `why`, `retitle`/`rename` → `spec --title`, `setup` → `init`, `defaults` → `config --defaults`, `version` → `--version`, `plan show` → `context`, `memo` and `digest` → `dream`, `compact --tasks` → `dream`.

`<ref>` names a task: its id (a random 8-character hash like `b4tk7s2m`, a 4+ character prefix of it, or a legacy sequential number), its slug, its exact title, a run of whole words only one title has, or `current` / `@` — the task this conversation wrote to, else your most recently touched one in `working`, then `validating`, then `planning` (an omitted ref means `current`; commands that take only a ref accept several words). That is all a **write** accepts. A **read** (`context`, `pr`, `continue`, `recall --task`) also takes a substring or a fuzzy title — `dolly continue oauth login` finds the OAuth task — and says which task it picked. When a ref fits several tasks, a terminal gets a type-to-filter picker; a script or an agent gets the candidates and exit 1.

Every command that produces data takes `--json`. Every text or file flag accepts `-` to read stdin — stdin is never read unless you ask, and only one flag per command may. Unknown flags are an error, not silently ignored. `-v` / `--version` counts only before the command; after it, `-v` is just a word (`dolly step x -m -v` logs "-v"). In `dolly status <ref> <status>` the status is the last word, so a several-word ref works.

## MCP tools

`dolly mcp` speaks MCP over stdio, no dependencies. Registered by `dolly init` / `dolly install` when asked (`--mcp`, or `install.mcp` in config) for agents that support it.

`dolly_board` · `dolly_context` · `dolly_task_new` · `dolly_step_add` · `dolly_spec_update` · `dolly_status_set` · `dolly_plan` (action: start / check / set / qa / finalize) · `dolly_project` · `dolly_why` · `dolly_recall` · `dolly_compact` · `dolly_dream` · `dolly_reindex`

Deliberately absent: setup (`init`, `install`, `uninstall` — prompting a JSON-RPC stream is a hang), `continue` (it spawns a TUI), `pr` (opening a PR is a person's call; `dolly pr` prints the text), and the maintenance commands.

**Which store a call works on.** One server often serves several projects, so each call resolves its store, in order: `DOLLY_DIR` if the environment pins one; the call's `project` argument (an absolute path, a `file://` URI, or the name of one of the client's roots); the client's roots — the one root, or the one root with a store, or the one holding the server's working directory, never a guess between several; else the server's working directory. Roots are asked for only when the client declares the capability, and asked again on `roots/list_changed`. A write never creates a store in your home directory, at `/`, or anywhere that is not a git repository — it says to pass `project` or run `dolly init` there. Refs follow the CLI's rule: write tools take only a ref that names one task, read tools may guess and say which task they took. Protocol revisions 2024-11-05 through 2025-11-25 are accepted (JSON-RPC batches only under 2025-03-26, the one revision that had them).

## Agent instructions

Skills, slash commands and the instruction blocks written into `CLAUDE.md` / `AGENTS.md` / Cursor rules are all written in a compressed register — articles and filler dropped, every command, path, flag and gate kept exact. The block every session loads is held under 2KB of essentials (about 1.6KB, plus a one-line version stamp); the full guide is the **dolly** skill (loaded when relevant) or `dolly guide`. Sizes are asserted in `tests/footprint.test.mjs`, so they cannot creep back.

## Contributing

```bash
git clone https://github.com/nick-delirium/dolly.git
cd dolly
npm install     # installs TypeScript, then `prepare` builds dist/
npm link        # puts `dolly` on your PATH, pointing at this checkout
npm test        # builds, then runs the suite against dist/
```

CI (`.github/workflows/ci.yml`) runs the same `npm ci && npm test` on Node 20, 22 and 24 on Linux and Node 22 on macOS, then packs the npm tarball and installs it into an empty prefix to check that what ships runs.

`npm install` first is **not optional**: `npm link` runs the `prepare` script, and on a fresh clone with no `node_modules` that fails with `tsc: command not found`.

After editing `src/`, rebuild — the global `dolly` resolves to `dist/cli.js`, not to your sources:

```bash
npm run build   # or `npm run dev` to watch, or just `npm test` (it builds first)
```

### After a `git pull`

```bash
npm install     # that's it
```

The link itself survives a pull: it points at the checkout *directory*, not at a snapshot. But `dist/` is gitignored, so **a pull never updates the compiled output** — your `dolly` keeps running the previous build until you rebuild. `npm install` covers both cases, since `prepare` recompiles and you can't tell from a pull whether devDependencies changed. `npm run build` alone is enough when they haven't.

This one bites silently: the symptom is a fix that "doesn't work" because you're still running a stale `dist/`.

**Re-run `npm link` only if `package.json`'s `bin` changed.** npm materialises one symlink per bin entry at link time, so a newly added or renamed binary won't be on your PATH until you link again.

Undo the link with `npm unlink -g @dlrm/dolly`.

### Cutting a release

```bash
# CHANGELOG.md: rename "Unreleased" to the new version and date
npm version patch          # or minor/major — bumps package.json and tags vX.Y.Z
# bump .claude-plugin/plugin.json to match (a test enforces this)
npm test && git push --follow-tags
npm publish                                          # → the `latest` tag
npm dist-tag add @dlrm/dolly@"$(node -p 'require("./package.json").version')" next
```

The last line moves `next` up to the release, so snapshot users are never left on a prerelease older than what is already out.

A snapshot for the `next` tag:

```bash
npm version prerelease --preid next   # 1.0.0 → 1.0.1-next.0, then -next.1, …
# bump .claude-plugin/plugin.json to match
npm test && npm publish --tag next    # npm refuses a prerelease without --tag
```

The update check asks the registry for the tag the installed version follows. A checkout compares against the newest `vX.Y.Z` tag on the remote instead, so a release that is committed but not tagged is invisible to people running from clones.

The clone ships dolly's own `.claude/`, `.mcp.json`, `CLAUDE.md` and `.dolly/`, so once `dolly` is on your PATH a Claude Code session in the checkout gets the skills, slash commands, MCP server and hooks automatically — and `dolly board` shows the project's real task history. dolly is developed with dolly.

Requirements: Node ≥ 18. Zero runtime dependencies; TypeScript and `@types/node` are the only devDependencies. TypeScript → ESM.

Conventions worth knowing before a PR are in the project brief: `dolly project` (or read `.dolly/project.md`). The invariants section is the one to read first — the block markers in `context/*.md` are parsed, so changing their shape needs a migration in `src/migrate.ts`.

## Prior art

[OpenSpec](https://github.com/Fission-AI/OpenSpec) for spec-driven change folders and the archive-on-done idea. [graft](https://github.com/nanonets/graft) for git-tracked agent context and multi-agent install. [CodeGraph](https://github.com/nick-delirium/codegraph) for CLI/MCP parity. [caveman](https://github.com/JuliusBrussee/caveman) for the compressed instruction register and plugin layout.

MIT.
