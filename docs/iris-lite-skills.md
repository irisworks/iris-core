---
title: Iris Lite - Skills
description: Capability-gated, bundled-at-build-time skills and the activate_skill/read_skill_resource tools.
---

# Skills

Core's skills are bash scripts and none run in a Worker as they are. Lite offers a
skill only when the deploy can run it, and skills added by users are instructions
only - no scripts run.

## Capabilities

Each bundled skill can declare a `requires` list of capabilities. A skill is offered
only when every one of its requirements is available on this deploy:

| Requirement | Available when |
| --- | --- |
| `shell` | the opt-in container sandbox is on (`IRIS_SANDBOX_ENABLED=true`) |
| `browser` | the `BROWSER` binding (Browser Rendering) is configured |
| `code` | the `LOADER` binding (Worker Loader, currently in beta) is configured |
| `mcp:<server>` | that MCP server (see [MCP](iris-lite-mcp)) is configured and was reachable this wake |

None of these are on by default. To unlock a skill that requires `browser` or
`code`, add the binding to `wrangler.jsonc`:

```jsonc
"browser": { "binding": "BROWSER" },
"worker_loaders": [{ "binding": "LOADER" }]
```

A skill with no `requires` is always offered.

## What's bundled

Two instruction-only skills ship in v1:

- **self-extend** - the protocol Iris follows when it notices a capability it
  doesn't have yet: say so plainly, never fake it. Always available.
- **example** - a worked example of a skill with a bundled resource file
  (`notes.md`), read with `read_skill_resource`. Requires `code`, so it
  demonstrates the capability gate.

Skills ship as plain TypeScript modules read at build time (the same pattern as
the base constitution): there is no filesystem to read `SKILL.md` files from at
runtime.

The built-in tools already replace `get-secret`, `set-secret`, `schedule`,
`store-file` and `mcp`, so those core skills aren't ported. `firecracker-agent`,
`spawn-agent`, `upgrade-iris`, `serve-public`, `status` and `self-heal` manage a
VM and are dropped.

User-added skills (stored in an R2 bucket) are not supported in v1; only the
bundled skills above are offered.

## How the agent uses a skill

The index of available skills (name and one-line description) is a section of
the system prompt. To use one, the agent calls `activate_skill` with its name,
which returns the skill's full instructions, then `read_skill_resource` for any
bundled file. Neither the index nor activating a skill runs any code.
