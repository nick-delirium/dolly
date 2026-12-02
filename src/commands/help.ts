/**
 * The two commands that print documentation: `dolly help` (one screen, every
 * command) and `dolly guide` (the whole skill text). A new command needs a line
 * in HELP as well as an entry in `FLAGS` (cli.ts).
 */
import path from 'node:path';
import type { Args } from '../core/args.js';
import { readTextOr } from '../core/fsx.js';
import { VERSION } from '../core/pkg.js';
import { PKG_ROOT } from '../install.js';
import { fail } from './shared.js';

export const HELP = `dolly ${VERSION} — task memory + feature planning for coding agents

USAGE
  dolly <command> [args] [flags]

READ
  board [--status s] [--mine] [--tag x]       task board grouped by status
  context [ref] [--brief | -n N | --full]     rehydrate a task — the read before
                                              code (alias: show)
  project [<Section>] [set "<Section>" (--text t | --file f)]
                                              repo brief: what is true here; one
                                              section whole
  recall <words...> [--kind k,..] [--status s] [--since 30d] [--task ref]
         [-n N] [--all-projects]              search notes, specs, plans, dreams,
                                              the brief; ranked hits with path:line.
                                              --since: 12h, 3d, 2w, 6m or a date
  why <file...>                               tasks, commits and prose behind files,
                                              following git renames
  continue [ref] [--fork] [--print] [--session id]
                                              reopen the conversation a task was
                                              worked in
  pr [ref] [--create [--yes] [--draft] [--base b]]
                                              the task as a PR description: spec,
                                              criteria, what was done, files, how
                                              to verify. --create hands it to
                                              \`gh pr create\` (--yes off a terminal)

WRITE
  new "<title>" [--short t] [--full t | --file f] [--criteria c]...
                [--status s] [--tag x]
  step <ref> -m "<summary>" [--files a,b | --auto-files]
             [--detail t | --detail-file f] [--private] [--status s]
                                              --private: the detail stays on this
                                              machine (.dolly/.local/), uncommitted
  spec <ref> [--title t] [--short t | --short-file f] [--full t | --file f]
             [--criteria c... [--replace-criteria] | --add-criteria c...]
             [--reason why]                   --criteria is the whole new list:
                                              dropping any needs --replace-criteria
  status <ref> <status> [--note t]
  review [ref] [--status s]                   humans only: walk the validating
                                              queue — tick criteria, done, send back
  compact [ref] [--keep N] [--through NNNN] [--save --file f]
                                              roll a long task's old step bodies
                                              into one agent-written note
  dream [--since 3d] | --week [YYYY-Www]      consolidate recent work: material,
        [--save --through t --file f]         then save; lessons go to the brief
  dream show [period] | dream list

PLANNING
  plan start "<title>" [--brief t | --brief-file f]
  plan set <ref> "<Section>" (--text t | --file f)
  plan qa <ref> -q "<question>" -a "<answer>"
  plan check <ref>
  plan finalize <ref> [--short t] [--full t | --file f] [--force] [--status s]

ADOPT A CONVERSATION
  reindex [--list] [--session id] [--file f.jsonl] [--all-turns] [-n N]
          [--apply] [--into ref] [--title t] [--status s] [--rebuild]
          [--include-thinking]                read a transcript, print a digest,
                                              optionally import it

SETUP & MAINTENANCE
  init [--yes] [--store local|global] [--agents a,b] [--user handle]
       [--local|--global] [--no-mcp|--mcp] [--no-hooks] [--no-agents] [--dry-run]
                                              setup screen; again on an existing
                                              store to change it
  install [agent...] [--agents a,b] [--local|--global] [--mcp|--no-mcp]
          [--no-hooks] [--dry-run] [--list]
                                              \`install git-hooks\` (opt-in): a
                                              Dolly-Task: <id> trailer on commits
  uninstall [agent...] [--agents a,b] [--local|--global] [--dry-run] [--yes]
            [--purge-store]                   take out what install put in; the
                                              store stays (--purge-store moves
                                              it out, after you type "purge")
  doctor [--fix [--dry-run]]                  what is wrong here: store, renderings,
                                              lock, cache, privacy, git, installs,
                                              identity, versions. --fix repairs
                                              only what is safe and reversible
  config [get <key> | set <key> <value> | --defaults]
  projects [--prune]                          every project dolly knows
  whoami                                      your handle and this project's store
  guide [planning]                            the full agent guide (the skill text)
  update [--check] [--dry-run] [--force]      self-update
  migrate [--dry-run]                         upgrade an older .dolly/ layout
  mcp | hook session-start|stop|commit-msg | statusline
                                              for agent harnesses and git hooks

Every command that prints data takes --json. Every text or file flag takes -
to read stdin (one per command). \`dolly --version\` prints the version (only
before the command: after it, -v is just a word).

Text written to the store is scrubbed of secrets ([redacted:<kind>]) and the
home directory becomes ~. \`dolly config set redact false\` writes local.json
and turns that off for what you write yourself; imports are always scrubbed.

REFS
  <ref> = 8-char id (or 4+ char prefix) | slug | exact title | words only one
  title has | current | @. Reads also take a substring or fuzzy title and say
  which task they picked; writes refuse a guess and list the candidates.
  Omitted = current. Commands that take only a ref accept several words.

Every step is stamped with your handle: DOLLY_USER -> .dolly/local.json ->
gh api user (asked only from your own terminal, then cached) -> git
user.email / user.name -> $USER. Identity lives in local.json, which is
gitignored — a handle in the shared config.json would attribute every
teammate's steps to one person, so it is ignored. One person with two handles:
\`dolly config set aliases '{"alice":["alice-old"]}'\` (shared) — the board,
--mine, current and step numbers fold them; history keeps what it recorded.

What dolly derives from each task is cached per machine in .dolly/.local/cache/
and re-derived whenever one of the task's files changes. Deleting it is always
safe; DOLLY_NO_CACHE=1 runs without it.

Store location: DOLLY_DIR, else nearest .dolly/, else the store recorded for
this project in ~/.dolly/projects/index.json, else <repo-root>/.dolly, else
~/.dolly/projects/<name>-<hash>. \`dolly init\` switches between the last two.

That registry records every project and whether its store is in the repo, but a
.dolly/ on disk always wins over it — a directory cannot be wrong about
existing, an entry can be stale. \`dolly projects\` lists it.`;

/**
 * The full usage guide — the dolly skill's text. The instruction block every
 * session loads is kept to the essentials and points here, so an agent with no
 * skill support (Cursor, Codex, Gemini, Copilot) still has the whole guide one
 * command away instead of in every prompt.
 */
export function cmdGuide(args: Args): void {
  const which = args.positional[1] ?? 'dolly';
  const names: Record<string, string> = { dolly: 'dolly', planning: 'dolly-planning', 'dolly-planning': 'dolly-planning' };
  const name = names[which];
  if (!name) fail(`unknown guide "${which}" — \`dolly guide\` or \`dolly guide planning\``);
  // PKG_ROOT comes from install.ts, which resolves it from its own location;
  // a path built from this file's URL would point one directory too deep
  const file = path.join(PKG_ROOT, 'skills', name, 'SKILL.md');
  const raw = readTextOr(file);
  if (!raw) fail(`guide missing from this install: ${file}`);
  process.stdout.write(`${raw.replace(/^---\n[\s\S]*?\n---\n+/, '').trim()}\n`);
}
