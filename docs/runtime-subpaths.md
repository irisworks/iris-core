---
title: Runtime helper subpaths
description: Small pure helpers from @irisworks/iris-runtime that load without Node-only dependencies, so other runtimes (for example a Cloudflare Worker) can reuse them.
---

# Runtime helper subpaths

`@irisworks/iris-runtime` is a whole runtime: it needs Node, the file system and the
Pi agent packages. Some of its code is plain logic that does not need any of
that. Those pieces are exposed as **subpaths**, so a project on another runtime,
such as a Cloudflare Worker, can import just them:

```ts
import { redactKnownSecrets } from "@irisworks/iris-runtime/redact";
import { toTelegramHtml } from "@irisworks/iris-runtime/telegram-format";
```

The package is not on public npm yet. Until it is, depend on a local checkout.

## What is exposed

| Subpath | What it gives you |
|---|---|
| `redact` | Masks registered secret values in output. |
| `transport-types` | The transport contract types and prompt-profile registry. |
| `channel-observers` | Channel observer event kinds and the observer registry. |
| `bash-classify` | `classifyCommand`: deny / confirm / allow for a shell command, and the affirmation pattern. See [Bash policy](bash-policy.md). |
| `telegram-format` | Markdown to Telegram HTML, message chunking, reply context, the Telegram prompt profile and the Bot API message types. |
| `telegram-claim-core` | The owner-claim state machine behind a two-method storage interface (`read`, `write`). The file-backed `TelegramClaimManager` in core wraps it. |
| `event-format` | Event types, `parseEvent` for event files, and the `[EVENT:<file>:<type>:<info>]` message format. |
| `api-helpers` | Caller resolution from bearer tokens, constant-time secret comparison, session identity parsing and attachment validation (file-system access is passed in). |
| `context-helpers` | Strips stale `<dynamic_context>` blocks and normalises foreign tool-call ids. |
| `session-model` | The `Session` record and how a patch merges into it. |

Two caveats:

- **`nodejs_compat`.** Only `api-helpers` imports Node built-ins (`node:crypto`
  and `node:buffer`), so it needs the `nodejs_compat` flag in a Worker. The other
  subpaths have no imports beyond each other. `telegram-claim-core` uses the
  global `crypto`, which every Worker has.
- **Pi types in `transport-types`.** Its type declarations mention `ChannelState`,
  which comes from the engine and refers to Pi types. At run time the file imports
  nothing from Pi. A project that type-checks against it needs `skipLibCheck`, or
  should leave `ChannelTransport.createContext` alone.

The package root (`@irisworks/iris-runtime`) is unchanged. It is the library entry
for hosts that embed the whole engine on Node, and it is **not** safe to import
from a Worker.

## Rules for an exposed file

- It imports only other relative files, plus `node:crypto` and `node:buffer`
  (both work in Workers with the `nodejs_compat` flag).
- It never imports `fs`, `child_process`, `chalk`, the logger or any Pi
  package. Where a helper needs a file system or a logger, the caller passes it
  in (see the storage argument of `telegram-claim-core`).
- The core test suite walks every exposed file's imports and fails when one
  breaks these rules. Loading in a Worker is not enough of a check on its own:
  `nodejs_compat` provides stubs for modules like `fs`, so a file can load and
  then fail on first use.

To expose another helper, move it into its own file that follows these rules,
re-export it from the old file so core is unchanged, and add one entry to
`exports` in `iris-runtime/package.json`.
