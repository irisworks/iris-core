---
title: Iris Lite - Run code
description: The run_code tool, which runs JavaScript the agent writes in a separate locked-down Worker, and its limits.
---

# Run code

Workers block `eval` and `new Function`, so code the agent writes on the fly
cannot run inside Iris itself. The `run_code` tool runs it in a separate,
locked-down Worker instead. It is the only job of the tool: everything else the
agent does is a normal tool.

## How it works

The code is an ES module. Its default export is a function: it is called with the
`input` the agent passed, and what it returns comes back as the result.
`console.log` output comes back as stdout, and a thrown error comes back as stderr
with a failed status.

The script runs in a fresh isolate that has:

- **No network.** Any `fetch` fails.
- **No access to Iris's secrets or bindings.** It sees only this conversation's
  files, through `node:fs`/`node:fs/promises` - a smaller, async-only surface
  than the agent's own file tools: `readFile`, `writeFile`, `mkdir`, `rm`,
  `readdir`, `stat`, `lstat`, `readlink`, `symlink`, `chmod`, `access` and
  `open` (for reading or writing a range, or streaming, past `readFile`'s 1
  MiB cap). There is no `appendFile` or `rename` - write the whole file, or
  `readFile` then `writeFile` to move content elsewhere.
- **A time limit.** 60 seconds by default, and 180 seconds at most (the agent can
  ask for less or more with `timeoutSeconds`). A script that loops forever is
  stopped at the limit.
- **An output cap.** Each of the result, stdout and stderr is cut at 16,000
  characters before it reaches the conversation.

A call is not replayed if the object restarts while it runs: the agent is told it
was interrupted, because the script may already have written files.

## What it needs

The tool is offered when the Worker has the `LOADER` (Worker Loader) binding. The
standard `wrangler.jsonc` and the template declare it, so a normal deploy has it.
Worker Loader needs a Workers Paid plan.

If an install's `wrangler.jsonc` predates the binding, the tool is simply not
offered and everything else works. Add `"worker_loaders": [{ "binding": "LOADER" }]`
and redeploy to turn it on.

Skills that declare `requires: [code]` show up only when the tool is available.
