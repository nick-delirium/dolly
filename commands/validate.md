---
description: Hand a finished dolly task to the human for verification
argument-hint: "[ref] (default: current)"
allowed-tools: Bash(dolly:*), Bash(git:*), Read
---

!`dolly context "$ARGUMENTS" --brief 2>&1 | head -40`

Walk the Success Criteria one by one: is each met, and what proves it (test name, command output, file:line)? Anything unmet — say so plainly and do not move the task.

Then log a final step, and:

```
dolly status <id> validating --note "<exact steps for the human to check>"
```

`<id>` = the 8-char id of the task above.

Tell the user what to check, in order, with commands they can paste. Stop there — `done` is theirs.
