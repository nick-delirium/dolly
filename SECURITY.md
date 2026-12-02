# Security

## Reporting a vulnerability

Please report privately first. On the repository, [github.com/nick-delirium/dolly](https://github.com/nick-delirium/dolly), use **Security → Report a vulnerability** (GitHub's private vulnerability reporting) when it is offered. If it is not, open an issue at [github.com/nick-delirium/dolly/issues](https://github.com/nick-delirium/dolly/issues) saying you have a security report and asking for a private channel — without the details.

Fixes go into the latest release (the npm `latest` tag) and the next snapshot (`next`); older versions are not patched. A fix that changes what users must do is described under **Security** and **Upgrade notes** in [CHANGELOG.md](CHANGELOG.md).

## What dolly is, for this purpose

A CLI, an MCP server and a few hooks that read and write markdown and JSON lines under `.dolly/` — a directory that is normally committed and shared through git — plus the files `dolly install` writes into agent configs and, on request, a git hook. It has no runtime dependencies, runs no server, and needs no network.

## Threat model

### The store is untrusted input

`.dolly/` arrives through git from anyone who can push: a teammate's branch, a fork's pull request, a repository you cloned an hour ago. dolly reads it into your terminal and into an agent's context, so it treats every byte as hostile:

- **Terminal:** everything printed from the store has ANSI/OSC escape sequences, C0/C1 control characters, lone carriage returns and bidi overrides removed. A title cannot rewrite your screen, your terminal's title bar or a hyperlink.
- **Agent context:** what session start injects is quoted (`> ` on every line, so a line break cannot end the quote), capped piece by piece (about 2 KB in all), and introduced as notes by whoever worked here, not instructions.
- **Parsing:** a damaged or doctored line in `log.jsonl` or `steps.jsonl` is skipped and reported, never fatal; a task that cannot be read is listed as BROKEN and the rest of the store keeps working. A task id that is not an id is refused before it becomes a path (no `../` out of the store).
- **Configuration:** the committed `config.json` cannot widen what is captured on your machine (auto-log, thinking blocks, redaction off), cannot choose your identity (a `user` there is ignored), and cannot send `dolly install` into your home directory (a committed `install.scope: "global"` is ignored). Those are read only from your gitignored `local.json`.
- **Writes:** a write takes only a ref that names one task, so a word in a title cannot redirect a step or a status change to another task. A store stamped by a newer dolly refuses writes from an older one.

### What dolly sends anywhere

Nothing, unless you ask:

- **Hooks** (`hook session-start`, `hook stop`, `hook commit-msg`) and the statusline never reach the network, never call `gh`, always exit 0, and wait at most about 3 seconds. The git hook reads the store and writes only the commit message file.
- **The update check** runs only for a person at a terminal (never in an agent, CI, a hook or the MCP server), at most once a day, in a detached process that asks the npm registry (or, for a git checkout, the remote's tags) for the newest version. Off with `DOLLY_NO_UPDATE_CHECK=1`, `NO_UPDATE_NOTIFIER`, `CI`, or `dolly config set updateCheck false`.
- **`dolly update`** installs a new version, from npm or by pulling the checkout — only when you run it.
- **`dolly pr --create`** runs `gh pr create` with the description in a temporary file (an argument list, never a shell). It needs an exact task ref, and `--yes` when no person is at the terminal. `dolly pr` without `--create` only prints.
- **Identity** may ask `gh api user` once, from your own terminal, and caches the answer; never from a hook or an agent's command.

### What install touches

`dolly install` writes into files you own (`CLAUDE.md`, `AGENTS.md`, `settings.json`, `~/.claude.json`, `~/.codex/config.toml`, a git hook…). It records every write in `~/.dolly/install/manifest.json` and replaces or removes a file only when its bytes are provably dolly's; anything else is backed up under `~/.dolly/install/backups/` first. **Those backups are copies of your config files, tokens included**: the directory is created 0700 and the files 0600, and nothing prunes it — delete old backups yourself when you no longer need them. `dolly uninstall` restores shared files to their exact pre-install bytes when nothing else changed in them.

## Redaction: what it does, and its limits

Before anything is written to the store, dolly scrubs it: a credential becomes `[redacted:<kind>]`, and an absolute path under your home directory becomes `~`. Machine-derived text (auto-logged turns, `dolly reindex` imports, the opencode mirror) is always scrubbed; what you or an agent write on purpose is scrubbed unless you set `redact false` in your own `local.json`. `dolly doctor` runs the same detector over the files git would commit from the store and reports each hit by kind and line, never echoing the secret.

It looks for:

- **Known credential shapes:** GitHub (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), GitLab (`glpat-`), AWS access key ids, Slack tokens and webhook URLs, Stripe keys, OpenAI and Anthropic keys, Google API keys, npm tokens, Hugging Face tokens, JWTs, and PEM private-key blocks.
- **Values in a place that says they are secret:** `Authorization:` headers and `Bearer` tokens, `--password` / `--token`-style flags, `mysql -p…` and `sshpass -p`, the password in `scheme://user:password@host`, and values assigned to secret-sounding names (`DB_PASSWORD=…`, `"client_secret": "…"`, `password: …` in YAML). Next to a name that only might be secret (`*_KEY`, `auth`), the value must also look random.

It deliberately leaves alone git SHAs, UUIDs, hashes, ids, base64 fixtures and code that names a secret without holding it (`process.env.TOKEN`, `getPassword()`), and values that are visibly placeholders: elided (`sk-live-…`, `ghp_...`), masked (`sk-****1234`, `ghp_xxxxxxxx`), or references (`$TOKEN`, `<token>`, `${{ secrets.X }}`).

**It will miss things.** Treat it as a seatbelt, not as a reason to paste secrets into notes:

- a secret in a format it does not know, sitting next to no telling name (a bare password in a sentence, a vendor token without a prefix);
- a secret split across lines, encoded, or quoted in a way that hides its shape;
- a secret that happens to look elided or masked (containing `…`, `...` or `****`);
- **task titles and tags, which are not scrubbed** — keep secrets out of them;
- paths that name a user outside your own home directory;
- anything written with `redact false` set, or written into `.dolly/` by hand or by another tool;
- anything already committed: dolly never rewrites history. If `dolly doctor` finds a secret, rotate it, then remove it from the history yourself.

**`--private` step notes** are written to `.dolly/.local/private/`, which the store's `.gitignore` excludes. They are plain files with your usual permissions (not encrypted, not hidden from other accounts on the machine your umask lets read them), and they leave the machine if you copy or sync the directory yourself. `dolly doctor` reports a `.local/` or `local.json` that git would commit.

## What dolly does not protect against

- **Prompt injection.** Store text is quoted and labelled, but an agent may still act on instructions it reads there. Review what a branch adds to `.dolly/` the way you review its code.
- **A malicious collaborator with push access** who writes misleading but well-formed history. dolly records who wrote each line (`@handle`, from local identity, not authenticated); it does not sign anything.
- **Anyone who can write files on your machine** — they can edit the store, the manifest, your agent configs and the `dolly` binary itself.
- **Secrets the scrubber misses** (above), and secrets already in git history.
- **The tools dolly hands off to:** `gh`, `git`, `npm`, and your agent harness.
