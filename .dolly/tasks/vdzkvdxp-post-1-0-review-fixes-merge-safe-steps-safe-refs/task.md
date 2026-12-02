---
id: vdzkvdxp
slug: post-1-0-review-fixes-merge-safe-steps-safe-refs
title: "Post-1.0 review fixes: merge-safe steps, safe refs, redaction, cache, doctor/uninstall, MCP roots, dolly pr"
status: validating
owner: nick-delirium
collaborators: [nick-delirium]
tags: [review]
steps: 10
spec_version: 1
created: 2026-12-01T13:18:11Z
updated: 2026-12-02T15:42:34Z
sessions: [86796214-7075-442a-81ba-44af73ca8105]
---

# vdzkvdxp · Post-1.0 review fixes: merge-safe steps, safe refs, redaction, cache, doctor/uninstall, MCP roots, dolly pr

<!-- dolly:header -->
`validating` · spec v1 · @nick-delirium · 10 steps · updated 2026-12-02 15:42Z
<!-- /dolly:header -->

## Spec

Fix the 2026-12-01 full-review findings in seven packages: split cli.ts; integrity core (step storage that survives union merge, line-level events, lock, fault isolation, safe appends); refs/untrusted input/redaction/gates; cache + hooks + auto-log; install safety + uninstall + doctor + MCP roots; retrieval quality; dolly pr + CI + docs.

## Success Criteria

- [ ] two clones logging steps on one task merge with every step body intact and attributed
- [ ] a write command never resolves a subsequence-only fuzzy ref without confirmation
- [ ] fake tokens in prompts and Bash lines are redacted in auto-log and reindex output
- [ ] one malformed task or log line never breaks other tasks, hooks or MCP
- [ ] board, statusline and hooks stay under ~150ms at 1k tasks on a warm cache
- [ ] install preserves file modes and user files; dolly uninstall reverses it; dolly doctor reports store and install problems
- [ ] MCP resolves the store from client roots and never creates one implicitly
- [ ] dolly pr renders a task as a PR description
- [ ] this repo's own store migrates with byte-identical step bodies
- [ ] npm test green; packed tarball installs and smoke-tests clean

## Full Context

- full spec + every superseded version: `context/spec.md`
- full context of every step: `context/steps.md`
- planning interview, when the task was planned: `context/plan.md`

## Log

- `2026-12-01 13:18Z` @nick-delirium: status todo → working.
- `2026-12-01 13:31Z` @nick-delirium: WP0: cli.ts split into a 349-line entry plus src/commands/ (10 modules), no behaviour change; 363/363 tests, output byte-identical across 108 invocations. Uncommitted in worktree .claude/worktrees/review-fixes.
  files: `src/cli.ts`, `src/commands/shared.ts`, `src/commands/help.ts`, `src/commands/tasks.ts`, `src/commands/plan.ts`, `src/commands/recall.ts` +5 more · full: `steps.md#0001-nick-delirium`
- `2026-12-01 14:34Z` @nick-delirium: WP1: merge-safe step storage (context/steps.jsonl, renderings never parsed back), events v2 with a logical clock, exclusive lock, validated reads, store v9 (auto) + v10 (dolly migrate); 406/406 tests; real-store copy migrates byte-identical. Uncommitted in the worktree.
  files: `src/core/steplog.ts`, `src/core/renderings.ts`, `src/core/validate.ts`, `src/core/problems.ts`, `src/core/log.ts`, `src/core/lock.ts` +3 more · full: `steps.md#0002-nick-delirium`
- `2026-12-01 15:11Z` @nick-delirium: WP2: writes refuse guessed refs (LooseRef), core scrubber on every store write, step --private, local-only capture switches, quoted+capped session start, stricter plan gate, criteria guard, agent env gate, stdin on -; 440/440 tests, no store-version change. Uncommitted in the worktree.
  files: `src/core/redact.ts`, `src/core/store.ts`, `src/core/task.ts`, `src/core/plan.ts`, `src/core/session.ts`, `src/core/tty.ts` +5 more · full: `steps.md#0003-nick-delirium`
- `2026-12-01 16:29Z` @nick-delirium: WP3: disposable per-task cache (.local/cache), per-command memo, hooks/statusline never fail and never call gh, git-based auto-log, harness-process session attach, recall overflow fixed; 468/468 tests; 1k-task board ~100 ms warm (was ~2 s). Uncommitted in the worktree. PAUSED before WP4 at the user's request.
  files: `src/core/taskcache.ts`, `src/core/run.ts`, `src/core/store.ts`, `src/core/recall.ts`, `src/core/identity.ts`, `src/core/git.ts` +5 more · full: `steps.md#0004-nick-delirium`
- `2026-12-02 12:49Z` @nick-delirium: WP4: manifest-based install (provable ownership, backups, in-place JSON/TOML edits), dolly uninstall with exact restore, dolly doctor (+ --fix, --json), MCP roots + project arg; 509/509 tests; install→uninstall round trip byte-identical in a sandbox. Uncommitted in the worktree.
  files: `src/install.ts`, `src/footprint.ts`, `src/uninstall.ts`, `src/doctor.ts`, `src/mcp.ts`, `src/core/manifest.ts` +6 more · full: `steps.md#0005-nick-delirium`
- `2026-12-02 13:34Z` @nick-delirium: WP5: recall stems/camelCase/typo policy (hits@3 17→31 of 33), decisions read from prose, why canonicalises paths and follows renames, 20 KB context budget, dolly project <Section>, dream byte cap + fill order, identity aliases; 534/534 tests. Uncommitted in the worktree.
  files: `src/core/recall.ts`, `src/core/related.ts`, `src/core/render.ts`, `src/core/dream.ts`, `src/core/project.ts`, `src/core/identity.ts` +5 more · full: `steps.md#0006-nick-delirium`
- `2026-12-02 15:20Z` @nick-delirium: WP6 (dolly pr, git-hooks trailer, CI, docs) + full-package test; fixed 3 defects it found (criteria lost on merge, session-start cost, 1.0-branch step not imported after a woven merge); moved to the main checkout, store migrated to v10, global install refreshed; 578/578. Nothing committed.
  files: `src/core/pr.ts`, `src/commands/pr.ts`, `src/core/recover.ts`, `src/core/log.ts`, `src/core/git.ts`, `src/install.ts` +7 more · full: `steps.md#0007-nick-delirium~47ky`
- `2026-12-02 15:20Z` @nick-delirium: status working → validating. Nothing is committed (branch review-fixes, main checkout). Check: git diff reads sanely; npm test (578); dolly doctor here; try a write with a fuzzy ref (refused) and dolly pr vdzkvdxp; decide the release version (2.0.0 suggested) and whether to push so CI runs for the first time. Do not commit .dolly version bumps in repos shared with dolly 1.0 users.
- `2026-12-02 15:24Z` @nick-delirium: Version set to 2.0.0 (package.json, package-lock.json, plugin.json); CHANGELOG section dated 2026-12-02; 578/578. Committed and pushed on review-fixes; no tag yet — tag v2.0.0 after merge, then npm publish.
  files: `package.json`, `package-lock.json`, `.claude-plugin/plugin.json`, `CHANGELOG.md`
- `2026-12-02 15:31Z` @nick-delirium: Merged main (1.0.1: opencode session ids, assertStatus, CI/CodeQL/Dependabot) into review-fixes: status check and opencode resume ported into src/commands and session.ts, main's CI workflow kept and extended with the 2.0 smoke checks, 3 tasks from main migrated to v10; 583/583, CI smoke script passes locally.
  files: `src/core/session.ts`, `src/core/task.ts`, `src/core/plan.ts`, `src/commands/tasks.ts`, `src/commands/conversation.ts`, `.github/workflows/ci.yml` +2 more · full: `steps.md#0009-nick-delirium~3gb6`
- `2026-12-02 15:42Z` @nick-delirium: First CI run failed 5 tests on Linux only: 3 merge tests committed without a git identity (a runner has no fallback), 2 agent-gate tests saw the runner's CI env before DOLLY_AGENT. Tests fixed (explicit identity; isolate.mjs drops CI); reproduced locally with CI=true and user.useConfigOnly, 583/583.
  files: `tests/migrate-steps.test.mjs`, `tests/isolate.mjs`

