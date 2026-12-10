---
title: Observability (Langfuse)
description: Emit Langfuse traces for every Iris turn, correlated by session id, with token, cost, and tool-call detail.
---

# Observability (Langfuse)

Iris can emit a [Langfuse](https://langfuse.com) trace for every turn she runs.
Tracing is **off by default** and turns on as soon as a public/secret key pair is
present in the environment. When it is off, nothing is sent and no code path
changes.

Each trace is stamped with a **session id**, so a run's cost, tokens, and tool
calls can be read back with a single Langfuse call:

```
GET {LANGFUSE_HOST}/api/public/sessions/{sessionId}
```

## Configuration

Set these in `/iris/.env` (or the service environment):

| Variable | Required | Meaning |
| --- | --- | --- |
| `LANGFUSE_PUBLIC_KEY` | yes | Langfuse project public key (`pk-...`). Tracing stays off without it. |
| `LANGFUSE_SECRET_KEY` | yes | Langfuse project secret key (`sk-...`). Tracing stays off without it. |
| `LANGFUSE_HOST` | no | Base URL of the Langfuse instance. Defaults to `https://cloud.langfuse.com`. `LANGFUSE_BASE_URL` is accepted as an alias. |
| `LANGFUSE_ENVIRONMENT` | no | Environment bucket recorded on traces (e.g. `production`, `staging`). |
| `LANGFUSE_RELEASE` | no | Release/version string recorded on traces. |
| `LANGFUSE_TIMEOUT_MS` | no | Per-request ingestion timeout. Default `5000`. |
| `LANGFUSE_ENABLED` | no | Set to `false` or `0` to disable tracing even when keys are present. |
| `LANGFUSE_CAPTURE_IO` | no | Set to `false` or `0` to omit all prompt, reply, and tool payloads while still recording names, timings, tokens, and cost. See [What leaves the host](#what-leaves-the-host). |
| `IRIS_LANGFUSE_HOOK` | no | Path to a JavaScript module that adjusts the attributes stamped on every span. See [Overriding attributes](#overriding-attributes). |

Iris talks to Langfuse's OTel ingestion API (`POST /api/public/otel/v1/traces`,
OTLP/HTTP JSON) over plain HTTP with basic auth — no Langfuse SDK is installed.
This is the same transport the official Langfuse SDK uses internally, and the
only path that accepts the full observation type set including `TOOL`.

## What a trace contains

One trace per turn, named `iris-turn`:

- `sessionId` — the correlation key (see below)
- `userId` — the display name of the user who sent the message
- `input` / `output` — the user message and Iris's final reply
- `tags` — `iris`, plus `transport:<slack|telegram|web|…>`
- `metadata` — channel id, channel name, message timestamp, provider, model,
  stop reason, error message, and turn totals (cost, input/output/cache tokens)

Inside the trace:

- a **generation** per assistant message, with that message's model,
  `usageDetails` (input, output, cache-read, cache-write tokens) and
  `costDetails` in USD — so Langfuse's own trace and session totals add up
- a **`TOOL` observation** per tool call, named after the tool, with its
  arguments, result, timing, and `ERROR` level when the call failed
- a **`task-llm-call` generation** per model call a `task` made inside its
  isolated run, nested under that task's `TOOL` observation, with the same usage
  and cost, so the trace and session totals include task spend. Its `input` (omitted when `LANGFUSE_CAPTURE_IO` is off) is only a short descriptor: the `context`
  (`full` or `lean`), the system prompt's size in characters, and the tool
  names. A turn that only asked for tools has the tool calls it asked for as
  its output. A task that fails or times out is recorded too, with the failing
  call at `ERROR` level.
- a **`TOOL` observation** per tool call the task ran inside its isolated run
  (bash, read, edit, MCP tools, and so on), nested under the same task
  observation, with its arguments, result, timing, and `ERROR` level when the
  call failed. Read-only calls are included.

Scheduled `--as-task` runs are not recorded yet.

Session, user, environment, release, trace name and tags are stamped on
**every** observation, not only the trace's root span. Langfuse v4
(events-only mode) reads them per observation, so a generation without them
would be missing from the session's cost and token totals and from Session ID
filters. Likewise the turn's message and reply are sent both as trace
`input`/`output` and as the root observation's `input`/`output`, which is what
v4 shows. Sending both keeps older servers working, at the cost of carrying the
(capped) message and reply twice in the root span.

Input/output fields are capped at 20,000 characters. Structured payloads (tool
arguments) are measured by their serialized size and, when oversized, recorded
as a truncated JSON string rather than an object.

Each generation's `input` is the run's messages before that call, in chat
format: the user's message, earlier replies with their tool calls, and tool
results. Its `output` is the reply with its tool calls, capped at 19,000
characters. Each input message is capped at 2,000 characters (a reply's
tool-call arguments share that budget), and the
list keeps the first message plus the latest ones, at most 40 and within the
same 20,000-character cap as every other field, so Langfuse's session view can
show the turn as a conversation. The system prompt, the per-turn
`<dynamic_context>` block (memory, user details, MCP status), earlier turns and
thinking are never sent. Token and cost figures still cover
everything the model received, since they come from the provider's usage
report.
A task's `task-llm-call` generations are the exception: they carry only the short descriptor above.

## What leaves the host

Tracing exports conversation content to whatever `LANGFUSE_HOST` points at, and
that defaults to Langfuse Cloud. With payload capture on, a trace includes the
user's message, Iris's reply, and **every tool call's arguments and result** —
which in practice means shell command lines, file contents she read or wrote,
and the resolved value of any secret a skill fetched. Nothing is redacted.

Decide deliberately:

- self-host Langfuse and point `LANGFUSE_HOST` at it, and/or
- set `LANGFUSE_CAPTURE_IO=false` to get cost, token, latency, and tool-name
  telemetry with no payloads attached

Error messages (`statusMessage` on a failed generation, `errorMessage` in trace
metadata) are still sent when capture is off, since they are what makes a failed
turn diagnosable — provider errors can quote request content.

The Langfuse keys themselves are read from the environment, used only as basic
auth, and never logged.

## Session correlation

The `sessionId` on a trace is:

- for session channels (`SESSION-<uuid>`, created by `POST /sessions` or
  `POST /sessions/open`) — the bare session UUID, exactly the value the API
  returned to the caller
- for any other channel — the channel id itself

`POST /sessions/:id/message` echoes `sessionId` alongside `text` in its
response, so a caller that only holds a turn response can still resolve the
session to look up its traces.

Multi-turn sessions accumulate one trace per turn under the same session id;
Langfuse aggregates them at the session level. In the Langfuse UI, the Sessions
page lists a session's turns in order, and opening a turn shows its tree of
generations and tool calls.

## Overriding attributes

Set `IRIS_LANGFUSE_HOOK` to the **absolute** path of a JavaScript module
(`.mjs`, or `.js` in an ESM package) to change what every span carries without
patching core. A relative path resolves against the process's working
directory, which under systemd is usually `/`. The module is loaded once at
startup and exports a **synchronous** `attributes` function (named, on its
default export, or as the default-exported function itself):

```js
// langfuse-hook.mjs
export function attributes(start, defaults) {
  // start: { sessionId, channelId, userId, name, transportId, model, provider, ... }
  // defaults: { "langfuse.session.id", "langfuse.user.id", "langfuse.environment",
  //             "langfuse.release", "langfuse.trace.name" } (only those that are set)
  return {
    "langfuse.session.id": `team-a:${defaults["langfuse.session.id"]}`,
    "langfuse.trace.metadata.team": "team-a",
  };
}
```

The returned entries are merged over the defaults and stamped on the root span
and every child. Only the five default keys and `langfuse.trace.metadata.*`
are accepted; other keys (observation fields, tags) are ignored. A non-string
or empty value removes that attribute, including a `langfuse.trace.metadata.*`
key Iris itself writes (such as `channelName`), except `langfuse.session.id`,
which always stays. The session id a hook sets is also the one the trace logs and
records in its metadata, and a metadata key the hook sets replaces the value
core would write. The hook receives copies, so it cannot change the trace's
payload, and with `LANGFUSE_CAPTURE_IO=false` its `start` has no `input`.
Values are capped at 2,000 characters. If the module cannot be loaded or does
not finish loading within 5 seconds, or `attributes` throws or returns a
promise, tracing keeps the defaults and logs one warning; a hook can never fail
a run or block startup.

The hook runs in-process with the service's full privileges, so treat the module
like the rest of `/iris/.env`. With input capture on, the hook also receives the
user's message; with `LANGFUSE_CAPTURE_IO=false` it does not.

Each generation re-sends the turn's message window (up to 40 messages, 20,000
characters), so a long tool-heavy turn buffers a noticeable amount of input
attributes until the trace flushes. Windowing keeps tool results paired with
their calls. Default capture now includes tool results (each capped at 2,000
characters), which can contain file contents; set `LANGFUSE_CAPTURE_IO=false`
to send none of it.

The `iris` service loads the hook at startup. A host that embeds the runtime as
a library calls `loadLangfuseHook()` (exported by the package) once before its
first run.

A hook that changes `langfuse.session.id` also changes how traces are found: the
`sessionId` that `POST /sessions/:id/message` returns is still the Iris session
id, so a caller that looks traces up by it must apply the same rename.

## Failure behaviour

Tracing is best-effort and never affects a run:

- missing keys — no-op, no requests
- ingestion errors, timeouts, or an unreachable host — logged once per failure
  streak as a warning, run outcome unchanged
- a turn with enough tool calls to exceed the ingestion endpoint's request-size
  limit is split across several requests, so one large observation cannot cost
  you the whole trace
- traces are flushed at the end of each turn (both the success and error paths),
  so the trace is queryable as soon as the turn's response is returned

## Verifying

With keys set, run a turn and look for this line in `journalctl -u iris -f`:

```
Langfuse tracing enabled → https://cloud.langfuse.com
[SESSION-<uuid>] Langfuse trace <traceId> (session <uuid>)
```

Then confirm the trace landed:

```bash
curl -s -u "$LANGFUSE_PUBLIC_KEY:$LANGFUSE_SECRET_KEY" \
  "${LANGFUSE_HOST:-https://cloud.langfuse.com}/api/public/sessions/<uuid>" | jq '.traces[].totalCost'
```
