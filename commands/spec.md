---
description: Update a dolly task spec, keeping the old version in the same file
argument-hint: "<what changed>"
allowed-tools: Bash(dolly:*), Read, Write
---

Spec change requested: **$ARGUMENTS**

!`dolly context 2>&1 | head -60`

That is the current task. If the request names a different one, `dolly context <its id>` first. Follow the **dolly** skill. Write the new full spec to a temp file keeping every section the old one had, then, with the task's 8-char id:

```
dolly spec <id> --short "<2-5 lines>" --file <temp file> --reason "<why it changed>"
```

Only the criteria change? No version bump needed: `dolly spec <id> --add-criteria "<new one>"` appends; `--criteria` is the whole new list (unchanged text keeps its tick) and dropping any needs `--replace-criteria`.

If the change invalidates work already logged, log a step saying what needs redoing.
