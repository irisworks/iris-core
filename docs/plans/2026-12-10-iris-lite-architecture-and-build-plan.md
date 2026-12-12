---
title: "Iris Lite: architecture and build plan"
description: The settled architecture for Iris Lite on Cloudflare Workers (sessions, storage, memory, messaging, secrets, schedules, auth, install, packaging), the API contract, costs, skills, and a phased build plan.
---

# Iris Lite: architecture and build plan

Status: draft for review. Not yet implemented.
Builds on the [design doc](./2026-10-27-iris-lite-cloudflare-design.md) (#305, #322).
Tracking issue: [#304](https://github.com/irisworks/iris-core/issues/304).

This doc records what was settled in the architecture review of 2026-12-10, adds
what the code inventory and the API research found, and turns it into a phased
build plan. Where it disagrees with the design doc, this doc is newer (see
[Corrections to the design doc](#corrections-to-the-design-doc)).

How to read the labels:

- **Locked**: decided by the maintainers in the review.
- **Proposed**: a recommendation not yet confirmed.
- **Unverified**: a claim from research or docs that no one has tested. Each one
  has a spike in [Phase 0](#phase-0-spikes-no-product-code).

## 1. What Iris Lite is

Iris Lite is a single-tenant Iris that runs as one Cloudflare Worker with
Durable Objects, with no server to run. One deploy is one Iris. It is deployed
into the user's own Cloudflare account and costs nothing while idle, apart from
the plan fee. Later, iris-cloud can host many Lite deploys.

It does not replace `iris-runtime`. The VM install stays the full-power option
(host shell, `az`, `terraform`, sub-agent VMs).

### Scope of the first version (Locked)

In:

- **Telegram** as the chat channel (webhook, owner claim).
- **The sessions API** (HTTP) for every other client, such as the control-plane
  or a frontend like Zara's.
- Conversations, memory (global, chat, user), files, schedules and secrets that
  survive evictions, crashes and redeploys.
- Bring-your-own model key by default, Workers AI as an option.
- Install by script and by Deploy button.
- Published as npm packages.

Out for now:

- **A built-in web chat UI.** No WebSocket page, no web password or cookie login.
  "UI stuff later". Clients use the sessions API.
- Slack, sub-agents, the bridge protocol, host-shell skills, migrating a VM
  Iris's data into Lite, and the iris-cloud design.

## 2. Decisions log

| # | Topic | Decision | Status |
|---|---|---|---|
| 1 | Default model | The user's own key via AI Gateway is the default. Workers AI is an option. Unified Billing is left out of the first version. | Locked |
| 2 | Foundry and Bedrock | Stay in scope through a direct lane next to the gateway lane. The Bedrock spike is parked. When the direct lane lands is open. | Locked (timing open) |
| 3 | Tool-round limit | None, the same as core. | Locked |
| 4 | Shared code with core | Lite imports from a public `@irisworks/iris-runtime` npm package, through subpath exports only. No separate shared package. This reverses "copy first". | Locked |
| 5 | Pi 1.4 bump for `iris-runtime` | Not now. | Locked |
| 6 | Gateway routes core lacks | Not needed for self-serve. Built in a later phase, before iris-cloud. | Locked |
| 7 | Storage layout | One `IrisChannel` Durable Object, with its own SQLite, per conversation, on Pi's root session. | Locked |
| 8 | Session list | A `SessionRegistry` in `IrisWorkspace`, a derived index with no cache. | Locked |
| 9 | Web thread list | Server-side, the same registry. Core's browser-only list is not used. | Locked |
| 10 | Reset and delete | Reset uses Pi `reset()` and keeps history. Delete wipes the conversation. Two separate actions. | Locked |
| 11 | Conversation ids | `tg-<chatId>` for Telegram, a uuid for sessions API chats. | Locked |
| 12 | Channels in v1 | Telegram and the sessions API only. No web UI. | Locked |
| 13 | Memory | Three layers: global, chat, user. A built-in `memory` tool. | Locked |
| 14 | Message flow | Telegram webhook with fast ack; the object sends the reply. API supports sync and async. | Locked |
| 15 | Secrets | Encrypted rows in `IrisWorkspace`. They enter only through the authenticated API. | Locked |
| 16 | Schedules | A table in `IrisWorkspace`, fired by its single alarm. | Locked |
| 17 | Telegram claim and setup | Claim API behind `IRIS_API_TOKEN`; setup status endpoint; bot silent until claimed. | Locked |
| 18 | Model fields | `IRIS_MODEL_PROVIDER`, `IRIS_MODEL_API_KEY`, `IRIS_MODEL`; explicit, no silent fallback. Gateway forwarding of a Worker-supplied key is unverified (Phase 0 spike 2); the fallback is a key stored in the gateway. | Locked |
| 19 | Install routes | Both a script and a Deploy button. Script first in build order. | Locked |
| 20 | Packaging | Lite is published as its own public package, `@irisworks/iris-lite`; users get a thin template. | Locked |
| 21 | Skills strategy | TypeScript tools first; `run_code` optional; sandbox last. | Proposed |
| 22 | Pi version at the start of the build | The latest `agents` release on the day phase 1 starts, pinned exactly. | Proposed |

## 3. Architecture

```
 Telegram ───────▶ ┌──────────────── one Cloudflare Worker (one deploy = one Iris) ────────────────┐
 Sessions API ───▶ │ /telegram/webhook ──┐                                                        │
 (control-plane,   │ /sessions/* ────────┼──▶ IrisChannel DO   (one per conversation)             │
  any frontend)    │ /secrets, /config,  │      PiHarness + pi-durable + "iris" extension          │
                   │ /telegram/claim,    │      transcript, inbox, tasks  → its own SQLite (pi_*)  │
                   │ /setup/status       │      workspace files           → its own SQLite         │
                   │                     │      chat memory               → its own SQLite         │
                   │                     │            │ RPC                                         │
                   │                     ▼            ▼                                             │
                   │              IrisWorkspace DO  (singleton)                                     │
                   │                session registry, global + user memory, settings,              │
                   │                model config, telegram owner + claim, secrets, schedules        │
                   └──────┬────────────────┬──────────────────┬─────────────────────┬─────────────┘
                          ▼                ▼                  ▼                     ▼
                    AI Gateway       Workers AI         Dynamic Workers /      Container sandbox
                    (model calls)    (option)           Browser Run (later)    (optional, last)
```

### Components

- **Worker.** Stateless. It routes requests, checks auth, and talks to the two
  Durable Object classes. It is not running between requests.
- **`IrisChannel`** (one per conversation). Runs the Pi harness and holds the
  conversation's transcript, inbox, tasks, files and chat memory in its own
  SQLite database. It sends the Telegram reply when a run ends.
- **`IrisWorkspace`** (singleton, `getByName("workspace")`). Holds everything
  global: the session registry, global and user memory, settings, model config,
  the Telegram owner and claim state, secrets and schedules.
- **pi-durable** is the engine: the agent loop, a durable transcript and inbox,
  retries, crash recovery, and de-duplication by `operationId`.
- **`PiHarness`** (from `agents/harness/pi`) plugs pi-durable into a Durable
  Object: it supplies the SQLite storage, uses the object's alarm to wake and
  recover, and exposes `session.watch()` for streaming.
- **The `iris` extension** installs the prompt sections, tools and hooks.

Why not `pi-coding-agent`, the engine core uses today: it needs Node
(`child_process`, local files) and crashed in workerd in the spike.

### The harness in one picture

```ts
// illustrative, not final
export class IrisChannel extends DurableObject {
  harness = new PiHarness({
    harness: ({ storage, context, instrument }) =>
      Harness.open(storage, instrument({ models, registry: irisRegistry() }), context),
    defaults: { model, thinkingLevel }, // no maxTurns: no cap, as in core
  });
  lifecycle = Lifecycle.install(this).use(this.harness);
}
```

The registry is created per object, not at module scope. Each class needs a
`new_sqlite_classes` migration in `wrangler.jsonc`.

## 4. Sessions and storage

### One object per conversation (Locked)

Each conversation is one `IrisChannel` object with its own SQLite database and
Pi's root session. Pi keeps the transcript, inbox and tasks in its own `pi_*`
tables, so Lite does not design those.

Why one object per conversation rather than one object for all:

| | One per conversation (chosen) | One object, many Pi sessions |
|---|---|---|
| Delete | Wipe the object. Complete. | Pi has no session delete, so data lingers. |
| Failure containment | A storage error closes Pi for that object only. | It closes Pi for every chat. |
| Data separation | Files and memory are per chat. | Workspace is shared across chats. |
| Chat list | Needs a registry. | `sessions.list()`. |
| Cross-chat search, backup | Harder: many small databases. | One database. |
| Fit with Pi docs and the reference app | One object per conversation. | Off the documented path. |

Cost does not differ: storage is billed on the GB actually stored, not on the
10 GB per-object ceiling (see [Cost](#9-cloudflare-requirements-and-cost)).

Accepted costs: a registry to keep in sync, a busier `IrisWorkspace`, no
cross-chat search, harder backup and debugging, and a small wake-up per chat.

### The session registry (Locked)

`IrisWorkspace` holds a `sessions` table. The conversation object owns the chat;
the registry is a derived index of it.

| Column | Notes |
|---|---|
| `id` | The conversation id (see [Identity](#5-conversation-identity)). Primary key. |
| `transport` | `telegram` or `api`. |
| `external_key` | For Telegram: the chat and topic key. Unique with `transport`. |
| `title` | From the first user message at first; a model-written title later. |
| `user_id` | The sessions API `userId`, if any. |
| `created_at`, `last_active_at` | `last_active_at` is indexed, for listing. |
| `status` | `active` or `deleting`. |
| `integrations`, `metadata` | JSON, in core's `Session` shape. |

`SessionRegistry` is a small class in `workspace.ts` with `upsert`, `touch`,
`list`, `get`, `markDeleting` and `remove`. Channels call it over RPC. It is not
a framework.

Keeping it fresh:

- **Create.** The channel upserts its row on first use.
- **Activity.** The channel calls `touch` when a turn ends, not per message,
  throttled to once every few seconds, fire-and-forget with a retry.
- **Repair.** A channel re-upserts its row when it wakes if the row is missing
  or stale.
- **List.** One indexed query by `last_active_at`, paged. No cache; add a
  short-lived cache in the Worker only if load ever demands it.
- **Later (optional).** The workspace object pushes updates over a hibernating
  WebSocket, so a client sees a new chat at once. Core's `watch` route wants this.

### Reset and delete (Locked)

| Action | What it does |
|---|---|
| **Reset** | Pi `reset()`. The model starts a fresh context. Old entries stay stored behind the reset marker. `GET /history` returns `messages()`, the entries since the newest reset, so it looks empty like core's. |
| **Delete** | Mark the registry row `deleting`, wipe the object (`ctx.storage.deleteAll()`, which also removes that chat's workspace files), then remove the row. It also cancels that conversation's schedules. A crash mid-way leaves a `deleting` row to finish. |

Rules:

- No agent tool may read past a reset. Any history-search tool is scoped to
  `messages()`.
- No handoff note is passed on reset by default.
- `MEMORY.md` content and files persist across a reset, as in core.
- The UI or API wording makes the difference clear: reset starts fresh and keeps
  history; delete removes everything.

Unverified: that the model never sees pre-reset entries. This comes from Pi's
docs and is checked in Phase 0.

### Storage notes

- Workspace files live in the conversation object's SQLite (`@cloudflare/computer`).
- A per-conversation file cap (proposed 100 MB) and an upload size cap (core's is
  25 MB). Larger files go to R2.
- Compaction keeps the transcript small; files are what can grow.

## 5. Conversation identity

(Locked.) Two kinds of conversation:

| Source | Id and object name | Created by |
|---|---|---|
| Telegram | `tg-<chatId>`, plus `-<topic>` for topics, `tg-n<abs>` for negative group ids | Derived from the incoming update. No registry lookup, so the webhook is fast. |
| Sessions API | A random uuid | The Worker, on `POST /sessions` |

The registry records the `transport`. Core's `WEBUI-` and `SESSION-` prefixes are
not carried over. The same Telegram chat always maps to the same object, and
reset does not change it. Ids must match core's safe-id rule
(`^[A-Za-z0-9_-]{1,128}$`).

## 6. The agent

### The `iris` extension

A single Pi extension supplies what core's `agent.ts` assembles by hand:

- **Sections**, re-rendered before every request. Pi stores a new system entry
  only when a section's text changes, so unchanged memory costs nothing.
  - `constitution`: the base prompt from `data/CONSTITUTION.md`, with a workspace
    override.
  - `memory`: the three layers (see [Memory](#7-memory-and-files)).
  - `skills`: the index of available skills.
  - `channel`: the Telegram prompt profile (`TransportPromptProfile`).
- **Tools**, see [Tools](#tools).
- **Hooks**, later, for the approval flow.

Core's `buildSystemPrompt` text assumes a shell, a filesystem and event files, so
the sections are rewritten for Lite, not ported. Core's `<dynamic_context>`
injection into the user message is replaced by sections.

### Run limits (Locked: none)

There is no tool-round cap and no cost ceiling in Lite, as in core. Verified:
core's loop (`pi-agent-core` `agent-loop.js`) runs until the model stops calling
tools, a tool ends the run, or the run is aborted. Pi 1.8 does have an optional
`maxTurns` (unset means no limit; a run ends with `turn_limit`), so a cap can be
added later without new code. Backstops today: AI Gateway spend limits on the
gateway lane, the provider's own limits on the direct lane, and the user's stop
action. A model that loops will keep running until stopped.

### Pi handles

Compaction (and one retry when a provider rejects a request as too long), retries
with backoff, and crash recovery (an alarm restarts the object; tools marked
`replay: "safe"` run again, others report "interrupted" to the model). One limit:
an alarm invocation lasts at most 15 minutes, so a single model stream longer
than that can be cut off. This is documented, not designed around.

### Tools

Locked: built-in tools for memory, schedule, secrets and files. Proposed for the
rest.

| Tool | Purpose | Notes |
|---|---|---|
| `memory` | Read and write global, chat or user memory | New. See [Memory](#7-memory-and-files). |
| `schedule` | Create, list and cancel events | Replaces core's `schedule` skill. |
| Secrets tools | Name and metadata only for the agent; values via `proxyOnly` injection | Values never reach the model. |
| File tools (`read`, `write`, `edit`, `ls`, `grep`) | Work on the conversation's workspace | `createPiTools` from `@cloudflare/computer`, with the reference app's adapter. |
| `web_fetch` (and `web_search`) | Reading pages | `agents/webfetch/pi`, `agents/websearch/pi`. The browser "quick actions" are deprecated. |
| MCP tools | Remote MCP servers over Streamable HTTP | A small bridge from `MCPClientManager` to Pi tools, named `mcp__<server>__<tool>`. stdio is not supported. |
| TypeScript skill tools | `github`, `send_email`, `search_web`, `transcribe_audio` | Proposed. See [Skills](#10-skills). |
| `run_code`, browser | Optional capabilities | Proposed later. Paid only. |
| Container sandbox | Optional shell | Last. Needs the approval flow first. |

### Approval flow (for the sandbox, later)

Pi's `beforeTool` hook can park a call (`{ sleep: { signals, until } }`) and
resume it with `harness.signal()`. The approval flow becomes a native pause: a
hook runs core's `classifyCommand`, parks the call on "confirm", and a chat "yes"
resumes it. This replaces the design doc's block-and-resubmit pattern.

## 7. Memory and files

(Locked.)

| Layer | Scope | Lives in |
|---|---|---|
| Global | All conversations | `IrisWorkspace` |
| Chat | That conversation only | The conversation object's SQLite |
| User | One end user, keyed by the sessions API `userId` | `IrisWorkspace` |

- **Read.** The `memory` section renders all three layers each request, with a
  size cap per layer so memory cannot bloat the prompt. Core's `getMemory`
  concatenates global, channel and user memory the same way.
- **Write.** The agent cannot edit global or user memory with file tools, because
  the files it sees belong to the conversation's object. The built-in `memory`
  tool takes a scope (`global`, `chat`, `user`).
- **User ids** follow core's `SESSION_USER_ID_RE`.
- **Telegram has no user layer of its own.** A claimed Telegram bot has one owner,
  so Telegram conversations use the owner's user layer under the fixed user id
  `owner`. Only sessions API chats that send a `userId` get per-user memory.
- **Files.** Uploads and files the agent makes go in the conversation's
  workspace, within the per-conversation cap, with large files in R2.

## 8. Message flow and API

### Telegram (Locked)

1. Telegram sends the update to `/telegram/webhook`. The Worker rejects any
   request without the matching `X-Telegram-Bot-Api-Secret-Token` header (the
   `secret_token` the Worker set with `setWebhook`).
2. The Worker derives the object name, submits the update to that chat's object
   with `operationId = update_id`, and replies 200 at once. A Telegram retry
   becomes a no-op.
3. The object runs the agent. A Pi hook in the object sends the final answer to
   Telegram when the run ends. Because Pi recovers after an eviction, the reply
   still goes out. The Worker cannot do this, because its request has already
   ended.
4. Replies use core's pure helpers (Telegram HTML conversion and chunking).
   Commands: `/reset`, `/stop`, `/compact`.
5. A message that arrives mid-run steers the running work for Telegram.

No process listens between messages. Telegram pushes each update to the Worker,
Cloudflare starts it for that request, and an idle chat's object hibernates. The
trade-off is a small wake-up delay on the first message after a long idle.

### Sessions API

Auth: `Authorization: Bearer <IRIS_API_TOKEN>`. Lite refuses to start the API
without the token, because the Worker is on the public internet.

| Route | Notes |
|---|---|
| `GET /health` | Open. |
| `POST /sessions`, `GET /sessions`, `GET /sessions/:id`, `PATCH /sessions/:id` | Backed by the registry. |
| `DELETE /sessions/:id` | The delete action. |
| `POST /sessions/:id/message` | Submits with `X-Iris-Request-Id` as the `operationId`. Sync mode waits for the answer, with a timeout and a 504 like core. Async mode (`wait: false`) returns `202` with the operation id, and the result is fetched from `GET /sessions/:id/operations/:opId`. |
| `GET /sessions/:id/stream` | SSE from `session.watch()`, in core's event kinds (`thinking`, `status`, `tool`, `final`, `file`), with `:ping` keep-alive. A reconnect starts from the current view, with no replay. |
| `GET /sessions/:id/history` | `messages()` mapped to core's `log.jsonl` shape. |
| `POST /sessions/:id/stop` | Pi `abort()`. |
| `POST /sessions/:id/reset` | Pi `reset()`. |
| `POST /sessions/:id/attachments` | Raw body plus `X-Filename`, into the conversation workspace, within the size cap. |
| `POST /sessions/:id/inject-turn` | Core has it; the old design doc's table missed it. |
| `POST /event` | Writes an immediate event. |
| `GET/PUT/DELETE /secrets/:name`, `GET /secrets` | See [Secrets](#11-secrets). |
| `PUT /config/model` | Change provider, key or model without a redeploy. |
| `POST/DELETE /telegram/claim`, `GET /setup/status` | See [Auth and setup](#12-auth-and-setup). |
| `POST /telegram/webhook` | Telegram only, checked by its secret header. |

Not in v1: `POST /sessions/open` and `/sessions/email-inbound` (Slack and email),
`/escalate`, the bridge, and the secrets routes for sub-agents.

`X-Iris-Request-Id` does not exist in core. Lite introduces it as new contract.

### Control-plane parity (later phase)

The control-plane gateway also calls five routes core does not implement:
`POST /sessions/:id/warm`, `GET /sessions/watch`, `DELETE /sessions/:id`,
`POST /sessions/upload` and `POST /sessions/:id/abort`. Nothing calls them in a
standalone deploy, so they are built in the control-plane phase: `warm` is a
no-op that wakes the object, `watch` streams activity from the workspace
object, `upload` and `abort` are aliases of `attachments` and `stop`. Whether
core gets them first is decided then. A shared contract test runs against core
and Lite.

## 9. Cloudflare requirements and cost

### What Lite needs

- **Workers Paid plan ($5/month)** for the agent as designed.
- **Durable Objects (SQLite-backed):** `IrisChannel` and `IrisWorkspace`.
- **AI Gateway:** model calls on the gateway lane.
- **Workers AI:** the optional model path.
- **Dynamic Workers (`LOADER` binding):** `run_code` and scripted browsing. Paid
  only, in open beta.
- **Browser Run:** the browser tool.
- **R2 (optional):** large files and user-added skills.
- **Containers (optional, last):** the Linux sandbox.

### Free vs Paid, in context

| Need | Free | Paid |
|---|---|---|
| Telegram chat, sessions API | Probably works if the 10 ms CPU per request holds (untested) | Yes |
| History, memory, schedules, secrets | Yes, within 100k row writes a day and 1 GB per object | Yes, 10 GB per object |
| MCP, file tools, TypeScript skill tools | Yes | Yes |
| `run_code` | No (Paid only) | Yes |
| Browser | 10 min a day, 3 browsers, 60 s timeout | 10 hours a month, then $0.09 an hour |
| Linux sandbox | No | Yes, 375 vCPU-minutes a month included |
| iris-cloud hosting | n/a | Workers for Platforms, $25 a month |

Conclusion: Paid is required for the agent as designed. A Free deploy is only a
limited demo, and whether even that works depends on the unmeasured 10 ms CPU
limit.

### Storage and request cost

- **Storage:** 5 GB-month included, then $0.20 per GB-month, billed on what is
  actually stored. The 10 GB is a per-object ceiling, not a charge.
- **Rows written:** 50 million a month included, then $1.00 per million.
- **Rows read:** 25 billion a month included, then $0.001 per million.
- **Compute:** 1 million requests and 400,000 GB-s a month included.
- **Realistic:** a transcript is text and compaction keeps it small, so a
  personal deploy sits inside the included allowance. Files are what can grow.
  Worst case, 100 chats at 10 GB each would be about $200 a month, which needs
  abuse or a runaway loop, hence the file caps.
- **Dynamic Workers:** requests and CPU bill as normal Workers usage. A per-load
  fee of $0.002 per unique Worker per day is reported and waived during the beta;
  the official wording differs from the launch post, so confirm it.
- **Model usage** is billed by the provider, or by Workers AI.

Unverified: whether SQLite storage billing is live (it was due to start in
January 2026), and the current terms of the Dynamic Workers beta.

## 10. Skills

Today's 18 skills are bash scripts and none run on Lite as they are, even with
`run_code`, which is JavaScript. Only the optional sandbox (a real shell) runs
them unchanged. Proposed handling:

| Skills | In Lite |
|---|---|
| `get-secret`, `set-secret`, `schedule`, `store-file`, `mcp` | Built-in TypeScript tools, because Lite does these natively. |
| `github`, `send-email`, `search-web`, `transcribe-audio` | Rewritten as TypeScript tools that call the API directly, with `proxyOnly` credentials. |
| `azure`, `terraform` | Left to the sandbox unless an API-based rewrite is needed sooner. |
| `firecracker-agent`, `spawn-agent`, `upgrade-iris`, `serve-public`, `status`, `self-heal` | Dropped. They manage a VM. |
| `self-extend` | Works as instructions only. In Lite, skills users add can only be instructions, not scripts. |

Skills use a `requires:` frontmatter field (`shell`, `browser`, `code`,
`mcp:<server>`). A deploy offers a skill only when every requirement is
available. The Agents SDK `skills()` extension supplies `activate_skill`,
`read_skill_resource` and a `skills` section, but runs no scripts.

TypeScript tools run inside the Worker with no extra service, so they work on any
plan. What cannot run inside the Worker is code the model writes on the fly,
because Workers block `eval` and `new Function`. That is the only job of
`run_code`, which runs model-written JavaScript in a separate locked-down
Worker. Bash is needed only when a job depends on a real program: git and test
suites, `terraform`, `ffmpeg`, Python data work. That is the dev and ops case,
which the VM Iris or the optional sandbox serves.

## 11. Secrets

(Locked.)

- **Platform secrets** are Worker secrets set at deploy: `IRIS_API_TOKEN`, the
  Telegram bot token, `IRIS_ENCRYPTION_KEY`, and `IRIS_MODEL_API_KEY`. The agent
  never touches them.
- **User secrets** (a GitHub token, an email key) are encrypted rows in
  `IrisWorkspace`, in core's row shape: name, ciphertext, `proxyOnly`,
  `agentReadable`, source and timestamps. Encryption is WebCrypto AES-GCM, with
  the key from `IRIS_ENCRYPTION_KEY`. WebCrypto appends the tag to the
  ciphertext, so the separate `tag` column is dropped.
- **Entry:** only through the authenticated API (`PUT /secrets/:name`). There is
  no drop-link page, because there is no UI in v1. The agent tells the user to
  set the secret with that call.
- **`proxyOnly`:** the model never sees the value. A TypeScript tool, or an
  egress `Fetcher` (an outbound handler), adds the credential to requests to the
  listed hosts. Core's broker service map (`broker/services.ts`) seeds the list.
- **Losing or changing `IRIS_ENCRYPTION_KEY`** makes every stored user secret
  unreadable. Lite does not rotate it in v1: the user keeps a copy, and after a
  loss re-enters the secrets with `PUT /secrets/:name`. `GET /setup/status` flags
  rows that no longer decrypt. Rotation (re-encrypt under a new key) is later work.
- **Redaction:** core's `redact.ts` (pure) masks any secret value the agent does
  read, through the subpath exports.

## 12. Auth and setup

(Locked.)

- **Sessions API and secrets:** the bearer `IRIS_API_TOKEN`.
- **Telegram webhook:** the secret header check. Only the claimed owner gets
  answers; everyone else is ignored silently.
- **Claim without a terminal:**
  - `POST /telegram/claim` registers the webhook with `setWebhook` (with the
    secret token; idempotent), creates a single-use token with a 10-minute
    lifetime and returns the `t.me/<bot>?start=<token>` link. Because the Worker
    registers its own webhook, the Deploy button needs no separate post-deploy
    step beyond one call to this route.
  - The first chat to send `/start <token>` becomes the owner, stored in
    `IrisWorkspace`.
  - Until a claim exists, the bot answers nobody. Core's bot replies "not claimed
    yet"; Lite stays silent.
  - `DELETE /telegram/claim` resets ownership, replacing
    `IRIS_TELEGRAM_FORCE_RECLAIM`.
- **`GET /setup/status`:** shows what is missing (model key, no owner claimed),
  the deployed version and the latest published version, so setup is not
  guesswork.
- **Model fields**, used by the deploy form and the script:

| Field | Values | Notes |
|---|---|---|
| `IRIS_MODEL_PROVIDER` | `anthropic`, `openai` or `workers-ai` | Default `anthropic`, so bring your own key is the default. |
| `IRIS_MODEL_API_KEY` | The provider key | Required for `anthropic` and `openai`, ignored for `workers-ai`. |
| `IRIS_MODEL` | A model id | Optional, with a default per provider. |
| `IRIS_API_TOKEN` | Generated or pasted | |
| `TELEGRAM_BOT_TOKEN` | From BotFather | |
| `IRIS_ENCRYPTION_KEY` | Generated or pasted | |

With `anthropic` or `openai` and no key, the Worker does not fall back to Workers
AI. It reports "model key missing" in `/setup/status` and in its replies. The
model can be changed later with `PUT /config/model`, with no redeploy. A key sent
that way is stored as an encrypted row in `secrets` (name `model-api-key`), never
in the plain `settings` table, so the secrets table and `IRIS_ENCRYPTION_KEY`
exist from phase 1. A value set through the API overrides the deploy-time
`IRIS_MODEL_API_KEY`, and `GET /setup/status` reports which source is active. The
Workers AI choice uses a model flagged for tool calling (about 15 current models
are) and says in its first reply that it is the limited option.

## 13. Models

- **Gateway lane.** `createAI` from `agents/models/pi-ai` sends calls through AI
  Gateway. It routes five wires: `cloudflare-ai`, `anthropic-messages`,
  `openai-responses`, `openai-completions`, `google-generative-ai`. Through the
  `AI` binding the Worker is pre-authenticated, so there is no gateway token.
- **Bring your own key.** The provider key (`IRIS_MODEL_API_KEY`) is held as a
  Worker secret and sent with the request through the gateway, which forwards a
  key the Worker supplies. This keeps the gateway's logs, caching and spend
  limits and removes a manual dashboard step. This changes an earlier point,
  "the Worker never holds the provider key", in exchange for a simpler setup.
  A key stored in the gateway as the `default` alias is optional, and works for
  `env.AI.run` (catalog-string) requests only under that alias. Without one,
  such a request falls through to Unified Billing. Unverified: forwarding of a
  Worker-supplied key.
- **Direct lane (Foundry, Bedrock, custom).** Hosts the gateway does not route go
  direct through pi-ai providers, with the key from the encrypted secrets. A
  `models.json`-shaped config lives in `IrisWorkspace`, and the lane follows the
  `baseUrl` host.

| Core provider | Through `createAI` |
|---|---|
| Anthropic, OpenAI | Works |
| Mistral | Does not route (its API is `mistral-conversations`) |
| `azure-foundry` | Does not route: the Azure row matches `*.openai.azure.com`, not `*.cognitiveservices.azure.com` |
| `amazon-bedrock` | Does not route: no Converse wire, and SigV4 is unresolved |
| `custom` (vLLM, Ollama, Kimi, LiteLLM) | Does not route |

- **Foundry** should be simple (OpenAI-compatible, a different address and key).
  **Bedrock** needs a workerd spike first (Converse wire and SigV4, or Bedrock API
  keys). Direct-lane calls get no gateway logs or spend limits.
- Unified Billing is out of v1. It stays the natural metering point for
  iris-cloud.

## 14. Schedules

(Locked.)

- A `schedules` table in `IrisWorkspace`, with core's three types: `immediate`,
  `one-shot` (with `at`) and `periodic` (cron plus a timezone).
- The workspace object's single alarm is always set to the earliest due event.
- Firing submits `[EVENT:<file>:<type>:<info>] text` to the target conversation
  with `operationId = event id + fire time`, so a retried alarm does not deliver
  twice.
- A built-in `schedule` tool replaces core's `schedule` skill. The sessions API
  can also write events.
- Missed events: one-shots fire late (core deletes past ones unfired), and a
  periodic event fires once, not for every missed tick.
- Schedules live in the workspace object because `PiHarness` already uses each
  conversation object's alarm, and sharing it is undocumented.
- Deleting a conversation cancels its schedules, so a later event cannot revive a
  deleted chat. An event for a missing conversation is dropped and logged.
- Needs a cron parser that runs in workerd. Core uses `croner`; check it in the
  spike.
- Core's `task` tool (an isolated sub-run, off by default there) is not ported.
  If periodic events later bloat a transcript, the Pi-native answer is an
  isolated run or a sub-conversation.

## 15. Install, packaging and upgrades

### Packages (Locked)

- **`@irisworks/iris-runtime`** is published to public npm, with subpath exports (for
  example `@irisworks/iris-runtime/redact`). It is publish-ready today (`main`,
  `types`, `files`, `prepublishOnly`) and has been on public npm since 12 Dec
  (1.14.0). It must be public because the Deploy button builds
  without any private registry token.
- **`@irisworks/iris-lite`** is Lite's own public package: the Worker and the two
  object classes.
- **A thin template** is what a user's repo contains: `wrangler.jsonc`,
  `package.json`, and a `src/index.ts` that re-exports the Worker and the object
  classes from `@irisworks/iris-lite`.
- Exact pins for `agents` and the Pi packages, shipped together.

Subpath exports only, with these rules:

- Each exposed file imports nothing workerd cannot run. `node:crypto` and
  `node:buffer` are fine under the `nodejs_compat` flag; `fs`, `child_process`,
  `chalk` and `pi-coding-agent` are not.
- A CI test imports every exposed file in workerd, so a careless Node import
  fails the build.
- Core's `engine/log.ts` pulls in `chalk`. Modules Lite uses get a small log shim
  or a `console`-based log.
- Several useful functions sit inside large Node-bound files, so they must be
  extracted to their own files first (see [Appendix A](#appendix-a-what-lite-takes-from-core)).

### Install routes (Locked: both)

**Script** (closest to today's VM install; built first):

1. `wrangler login` (a browser sign-in) or a Cloudflare API token.
2. Ask for the Telegram bot token and the provider key (and provider); generate
   `IRIS_API_TOKEN` and the encryption key.
3. Set the Worker secrets and run `wrangler deploy`, which also creates the
   objects and runs their migrations.
4. Call `POST /telegram/claim` and print the `t.me` link and a terminal QR.
5. The user scans, sends `/start`, and it works.

**Deploy button** (the no-terminal option; built after the script):

1. The user clicks the button, signs in to Cloudflare and GitHub, and fills in a
   form built from `.dev.vars.example` with descriptions from `package.json`.
2. Cloudflare clones the folder into a new repo in the user's GitHub (as the root
   of that repo), creates the objects and Workers AI, runs the `deploy` script,
   and sets up auto-redeploy on push.
3. Afterwards: one call to `POST /telegram/claim` registers the webhook and
   returns the claim link. Who makes that call without a terminal (a setup page,
   or a link the user opens) is still open.

| | Script | Deploy button |
|---|---|---|
| Feels like the VM install | Yes | No |
| Needs a terminal | Yes | No |
| Webhook and claim | Automated | Needs a post-deploy step |
| Upgrades | Re-run, or bump the dependency | Bump the dependency in their repo |
| Unknowns | Creating the gateway and key through the API | Migrations, bindings, subfolder build, post-deploy |

### Upgrades and versioning

- An upgrade is bumping `@irisworks/iris-lite` in the template. With the button, the
  repo redeploys on push.
- The template is a copy with no link back, so everything else lives in the
  package, and settings live in the Durable Objects and secrets, not in code.
- New Durable Object classes or renames need matching `new_sqlite_classes` or
  `renamed_classes` entries in the user's `wrangler.jsonc`. The upgrade note or
  the script handles that.
- Pi 1.8 migrates its store when it opens it, and an earlier Pi refuses to open a
  migrated store, so rolling back is blocked. Only roll forward. Test releases
  before publishing, and pin exactly. `agents` supports one Pi minor at a time
  (0.35.x is on Pi 1.8; Pi 1.9 shipped on 2026-12-09 and `agents` main is already
  moving to it).
- `GET /setup/status` shows the deployed and latest versions.
- Needs an npm organisation and a named owner, and a publish workflow.

## 16. Observability

- **Langfuse.** Core's `langfuse.ts` exports OTLP/HTTP traces with plain
  `fetch`. It is not Node-free: it uses `createHash`, `randomUUID` and `Buffer`.
  It works under `nodejs_compat`, or swap in `crypto.randomUUID`, `btoa`,
  `TextEncoder` and a non-crypto or async hash for span ids. Core's production
  traces are named `iris-turn`, not `iris-run`, and carry
  `langfuse.trace.metadata.source = "iris-runtime"`. Lite keeps the shape so
  existing dashboards work, fed from Pi's telemetry events.
- **Logs.** Console logs go to Workers Logs.
- **Gateway.** AI Gateway records every request on the gateway lane.

## 17. Security notes

- The API refuses to start without `IRIS_API_TOKEN`. The Worker is always public.
- The Telegram webhook is accepted only with the secret header. The bot answers
  nobody until claimed, and then only the owner.
- Secrets are encrypted at rest. `proxyOnly` values never reach the model, and
  redaction masks values the agent does read.
- Outbound network from executed code is off unless an outbound handler allows
  specific hosts.
- Compare constant-time on token checks (`secretMatches`), using WebCrypto's
  timing-safe compare.
- Core had no tool-round cap, and Lite has none: a looping model keeps running
  until stopped. Gateway spend limits are the backstop on the gateway lane.
- Upload and file-size caps stop one chat from filling storage.

## 18. Phased build plan

Each phase ends with something that runs. There is no web UI phase.

### Phase 0: spikes (no product code)

Short experiments on a test Cloudflare account (Workers Paid). Each answers a
question later phases depend on. Start from the Cloudflare reference app
(`cloudflare/agents`, `examples/next/harnesses/pi`).

1. **Reference app runs.** Deploy it, with a fork if needed. Check that Durable
   Object migrations apply and that `LOADER` and `BROWSER` bindings work.
2. **Model key through the gateway.** Confirm that the gateway forwards a key the
   Worker supplies, and what happens with no key (an error, or a silent charge
   to Unified Billing).
3. **Workers AI tool calling.** Run one tool-calling turn on a flagged model (for
   example `gpt-oss-120b`).
4. **Reset isolation.** After a Pi `reset()`, the model sees no pre-reset entries.
5. **Subpath import test.** Import a candidate subpath file in workerd, to prove
   the CI check.
6. **Cron parser.** `croner` (or another) runs in workerd.
7. **Free-plan CPU.** Run chat turns on a Free account to see whether the 10 ms
   limit breaks them (decides whether a Free demo tier is offered).
8. **Deploy button.** Migrations, bindings, form defaults and optional blank
   secrets, and whether a post-deploy step can set the webhook.
9. **Gateway and key through the API.** Whether the installer can create the
   gateway and store a key.

Done when each spike has a written answer.

### Phase 1: skeleton and shared package

- Create `iris-lite/` and the package setup: `@irisworks/iris-lite`, the thin template,
  and its CI job (install, type-check, tests). Add `iris-lite/` to
  `docs-guard.yml`.
- In core: extract pure functions into import-clean files, add the `exports` map,
  the workerd import test, and the publish workflow. Publish
  `@irisworks/iris-runtime` to public npm.
- Worker with `IrisChannel` and `IrisWorkspace` and the `new_sqlite_classes`
  migrations.
- Sessions API: create, list, get, patch, delete, message (sync and async), stream,
  history, stop, reset. `IRIS_API_TOKEN` auth. The registry and the reset and
  delete semantics.
- Models: the gateway lane with the locked fields, Workers AI as an option.
- The encrypted `secrets` table and `IRIS_ENCRYPTION_KEY`, used first for the model
  key set through `PUT /config/model`.

Done when: a bearer-authenticated `POST /sessions/:id/message` gets an answer, the
transcript and registry survive a redeploy, and a deleted chat is gone.

### Phase 2: the `iris` extension, memory and files

- Constitution, memory (three layers) and channel sections; the `memory` tool.
- File tools on the conversation workspace, with the per-conversation cap and
  upload size cap.
- Langfuse export.

Done when: the agent follows the constitution, remembers across conversations and
reset, and traces appear in Langfuse.

### Phase 3: Telegram

- Webhook route, secret check, update-id dedupe, fast ack, and the reply hook in
  the object.
- Claim API (`POST` and `DELETE /telegram/claim`) and `GET /setup/status`.
- Telegram HTML conversion and chunking, `/reset`, `/stop`, `/compact`, and
  attachments into the workspace.

Done when: a claimed bot chats on Telegram, and any other chat gets no answer.

### Phase 4: secrets and schedules

- The secrets API for user secrets (the table exists from phase 1), redaction, and
  `proxyOnly` injection.
- Schedules table, the workspace alarm, the `schedule` tool and `POST /event`.

Done when: a stored secret is used by a tool without the model seeing it, and a
periodic event fires once per tick after a restart.

### Phase 5: install and release

- The installer script, then the Deploy button.
- Publish `@irisworks/iris-lite` and the template; the upgrade note and migration
  guidance.

Done when: a fresh Cloudflare account reaches a working, claimed bot with one
script run, and then through the button.

### Phase 6: skills and MCP

- The `requires:` field and `skills()`; bundled skills ship in the package.
- TypeScript tools: `github`, `send_email`, `search_web`, `transcribe_audio`,
  with `proxyOnly` credentials. `web_fetch` and `web_search`.
- MCP over Streamable HTTP with the bridge to Pi tools.

Done when: the `github` tool works with a `proxyOnly` secret and an MCP server's
tools are usable.

### Phase 7: control-plane parity

- The five gateway-only routes, and a shared contract test against core and Lite.
- Decide whether core gets the routes first.

Done when: the control-plane gateway drives a Lite deploy through the contract
test.

### Phase 8: direct lane

- The `models.json`-shaped config and lane selection. Foundry first.
- The Bedrock spike, then Bedrock if it works. Custom hosts.

Timing is open: this may move up to right after phase 1. Done when: a Foundry
model and a Bedrock model each answer a tool-using turn.

### Phase 9: optional capabilities

- `run_code` (`CodemodeBackend`, 60 s default and 180 s maximum timeout) and the
  browser tool (`agents/browser/pi`, plus `@cloudflare/codemode`).
- The approval flow, then the container sandbox behind a setting.

Done when: the agent runs code and uses a page, and a destructive command waits
for approval.

### Later

Slack over the Events API, a web UI, a model-written session title, live sidebar
updates over WebSocket, iris-cloud (verify Workers for Platforms support for
Durable Objects, Worker Loader and Browser, then its own design), and R2-based
backup.

## 19. Risks and unverified items

| Risk or unknown | Mitigation |
|---|---|
| pi-durable is experimental, `PiHarness` is beta, and each `agents` release supports one Pi minor | Pin exactly; upgrade deliberately; roll forward only |
| Pi 1.8+ store migration is one-way | Test before publishing; no rollbacks |
| A looping model has no cap | Gateway spend limits; user stop; `maxTurns` is available later |
| Gateway may not forward a Worker-supplied key | Phase 0 spike; fall back to a key stored in the gateway |
| With no key, `env.AI.run` calls may charge Unified Billing silently | Phase 0 spike; the Worker errors instead of falling back |
| Pre-reset entries visible to the model | Phase 0 spike |
| Deploy button: migrations, bindings, post-deploy step | Phase 0 spike; the script is built first |
| `@irisworks/iris-runtime` modules not import-clean | Extraction work plus the workerd import CI test |
| 10 ms Free CPU limit | Phase 0 spike; Paid is the supported plan |
| SQLite storage billing and Dynamic Workers beta terms | Check current pricing pages |
| Workers for Platforms support for Durable Objects, Worker Loader and containers | Verify before the iris-cloud design |
| The 15-minute alarm cap cuts very long single streams | Document |
| `IRIS_ENCRYPTION_KEY` lost or changed makes stored secrets unreadable | User keeps a copy; re-enter secrets; setup status flags undecryptable rows |
| Registry and object drift | Repair on wake; ordered delete with a `deleting` state |

## 20. Open questions

1. **Direct-lane timing.** With the skeleton, or after? (Foundry and Bedrock stay
   in scope.)
2. **`run_code` and browser in v1,** or a later add-on after TypeScript tools?
3. **Free tier.** Offer a Free demo tier if the CPU spike passes, or say Paid
   only?
4. **Pi version at the start:** the current `agents` release on the day phase 1
   begins (Pi 1.8 today, Pi 1.9 imminent).
5. **A Cloudflare test account** on Workers Paid, and an owner and 2FA on the
   `@irisworks` npm scope (the scope already exists).
6. **Skills to rewrite first** and whether `azure` and `terraform` get API-based
   versions or wait for the sandbox.
7. **Setup without a UI** for non-technical users beyond the button. A small setup
   page is a later option.

## Corrections to the design doc

The review and the research found these differences from the October design doc:

- Lite has no web UI in v1. The "Web UI and Telegram by default" decision and the
  Web UI channel section are out of scope for now.
- Shared code comes from a public npm package through subpath exports, not copy.
- Pi has an optional `maxTurns`, and the doc's round-limit hook is not needed.
- `beforeTool` can park a call and resume on `harness.signal()`, so approval is a
  native pause.
- `createAI` routes five wires, not three; Mistral does not route. Bring your own
  key through `env.AI.run` needs the `default` alias.
- About 15 current Workers AI models document tool calling, so "few models" is
  too strong.
- The browser tool's "quick actions" are deprecated. Use `agents/webfetch/pi`.
- Dynamic Workers bill per Worker created per day on top of normal Workers usage.
- `X-Iris-Request-Id` does not exist in core. `inject-turn` is a core route the
  table missed.
- `langfuse.ts` is not Node-free, and traces are named `iris-turn`.
- An unclaimed Telegram bot in core replies "not claimed yet"; Lite stays silent.
- The Deploy button makes the folder the root of a new repo, so "pull from
  upstream" does not apply. Upgrades come from the dependency.
- The "outbound handler" is a `Fetcher` (`globalOutbound` or `egress`).

## Appendix A: what Lite takes from core

Paths are under `iris-runtime/src`. "Extract" means the function sits in a larger
Node-bound file and must move to its own import-clean file before it can be a
subpath export.

| Candidate subpath | From | State |
|---|---|---|
| Transport types and prompt profiles | `transport/types.ts` | Pure, expose. |
| Observer event kinds | `engine/channel-observers.ts` | Pure, expose. |
| Redaction | `engine/redact.ts` | Pure, expose. |
| Bash policy (`classifyCommand`, `AFFIRMATION_RE`) | `engine/tools/bash-policy.ts` | Pure function; the confirmation state uses fs, leave it. Needed for the sandbox phase. |
| MCP naming and mapping | `engine/mcp/tools.ts`, `engine/tools/truncate.ts` | Uses `createHash` (fine under `nodejs_compat`). |
| Telegram HTML and chunking, reply context | `transports/telegram/telegram.ts` | Extract into its own file. |
| Telegram claim logic | `transports/telegram/telegram-claim.ts` | Extract; swap fs persistence for storage. |
| Event parsing and `[EVENT:…]` format | `engine/events.ts` | Extract `parseEvent`. |
| Session helpers (`parseSessionIdentity`, `resolveCaller`) | `engine/api.ts` | Extract. |
| Session type and merge | `engine/sessions.ts` | Pure apart from fs. |
| `stripDynamicContext`, tool-call id helpers | `engine/context.ts` | Extract; the file imports Pi and fs. |
| Langfuse export | `engine/langfuse.ts` | `nodejs_compat` or a small crypto swap. |

Must be rewritten for Workers: the agent runner and session code (replaced by
`PiHarness`), the system-prompt text, memory and constitution loading, models and
`models.json` loading, the HTTP server and routes (on Worker `fetch`), the
sessions registry, event scheduling (`fs.watch`, timers), the Telegram long-poll
loop, `secret-store.ts` (on WebCrypto and rows), and the broker.

Core facts worth keeping: the constitution is `data/CONSTITUTION.md`; the memory
seed is `data/MEMORY.md`; core's `meta/sessions.json` and `log.jsonl` shapes are
what `/sessions` and `/history` map to; the test runner is `node --test` over
`dist/`, and CI has one `build` job under `iris-runtime`.

## Appendix B: Pi and Agents SDK notes (verified against `agents@0.35.1`)

- `agents@0.35.1` peers `@earendil-works/pi-durable`, `pi-ai`, `pi-schema`,
  `chord` and `pi-telemetry` at `~1.8.0`. Mapping: agents 0.30–0.32 → Pi 1.4,
  0.33 → 1.5, 0.34 → 1.6, 0.35 → 1.8.
- A session API: `submit(input, { operationId, whenBusy, whenIdle, onAbort,
  entry, notify })` returns once the input is stored and dedupes on
  `operationId`; plus `wait`, `abort`, `reset`, `continue`, `messages`,
  `entries`, `pending`, `busy`, `setModel`, `watch`. `harness.root()` returns the
  root session, created on first use. `harness.sessions` has `create`, `fork`,
  `get` and `list`, and no delete.
- `session.watch()` returns the current view first (the newest 50 to 100 entries
  and the partial answer), then changes. A reconnect is a new watch with no replay.
- Extensions: `registry.install({ name, sections, tools, hooks })`. Tools take
  `replay: "safe" | "unsafe"`. Hooks: `beforeTool`, `afterTool`, and the
  generation hooks `beforeRequest`, `afterResponse`, `onYield`, `afterTools`,
  `afterRun`.
- Workspace: `@cloudflare/computer` (`withWorkspace`, `ws.fs`, `CodemodeBackend`
  with the `LOADER` binding, R2 mounts). `createPiTools` returns `{ tools,
  execute }`, not Pi tool registrations, so the reference app's adapter is copied.
- Browser: `browserTool({ browser, loader })` and `browserRun(env.BROWSER)`, with
  bindings `BROWSER` and `LOADER` and `@cloudflare/codemode` installed. Idle tabs
  stay open 10 minutes by default.
- AI Gateway bring your own key (beta): add keys under Provider Keys, stored in
  Secrets Store as `{gateway}_{provider}_{alias}`. A key the Worker sends is
  forwarded instead.
- `wrangler dev`: SQLite Durable Objects and Worker Loader work locally; Workers
  AI and AI Gateway through the binding are always remote; Browser Run runs local
  Chrome with limited features unless `remote: true`.
- Reference app: `cloudflare/agents` `examples/next/harnesses/pi`. It has
  `PiHarness`, a Workspace, `watch()`, an operation-id outbox, tests and Workers
  AI. Also `agents/experimental/channels/telegram`, an experimental
  secret-checked webhook ingress to look at before building Telegram.

## Appendix C: tables

Workspace object:

```
sessions(id PK, transport, external_key, title, user_id, created_at,
         last_active_at, status, integrations JSON, metadata JSON)
  index: last_active_at; unique (transport, external_key)
memory(scope, owner, content, updated_at)            -- global and user layers
settings(key PK, value JSON)                         -- model config, telegram owner,
                                                     -- claim token (hashed) + expiry
secrets(name PK, iv, ciphertext, created_at, updated_at, source,
        proxy_only, agent_readable)
schedules(id PK, channel_id, type, text, at, schedule, timezone,
          next_run_at, last_run_at, status, created_at)
```

Conversation object (alongside Pi's own `pi_*` tables and the workspace files):

```
iris_memory(content, updated_at)                     -- chat layer
```

## Appendix D: glossary

- **Worker:** Cloudflare's serverless code, started per request.
- **Durable Object (DO):** a stateful object with a private SQLite database that
  wakes on demand and hibernates when idle.
- **pi-durable:** the durable agent engine from the Pi project.
- **PiHarness:** the Agents SDK adapter that runs pi-durable in a DO.
- **AI Gateway:** Cloudflare's proxy between the Worker and the model provider,
  with logs, caching and spend limits.
- **Dynamic Workers:** Workers created at runtime, used to run model-written code.
- **Lane:** a way to reach a model: through the gateway, or direct.
- **Registry:** the `sessions` table in `IrisWorkspace`.
- **Claim:** making the first Telegram chat the owner, with a one-time token.
