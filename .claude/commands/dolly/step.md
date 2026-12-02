---
description: Log the work just done as a dolly step
argument-hint: "[ref] (default: current)"
allowed-tools: Bash(dolly:*), Bash(git:*), Write
---

!`dolly context "$ARGUMENTS" --brief 2>&1 | head -30`

!`git status --porcelain 2>/dev/null | head -30`

Log it per the **dolly** skill — the summary is an outcome, not a restatement of the request, and the detail file is a handoff note for an agent with zero context:

```
dolly step <id> -m "<what you understood and did>" --auto-files --detail-file <notes>
```

`<id>` = the 8-char id of the task above. Detail that must not be committed (credentials context, customer data) → add `--private`: it stays in `.dolly/.local/`. Work complete? `dolly status <id> validating --note "<what the human must check>"`. Never set `done`.
