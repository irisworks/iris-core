# M1.8: Sessions API — message, stream, history, stop, reset — plan

Ticket: IRIS-230. Blocked by M1.4, M1.5 (both done). Uses M1.7's registry.
Plan: section 8, decisions 10 and 14.

## What this ticket is

M1.7 built the registry and the CRUD/delete lifecycle for sessions, but a
session created through it has no way to actually talk to the agent yet.
This ticket is the conversation routes every non-Telegram client uses:
send a message (sync or async), stream what's happening live, read the
history, stop a run, reset the context, and inject a silent note. All of
it is built directly on `IrisChannel`'s own `PiHarness` (`submit`, `wait`,
`abort`, `reset`, `messages`, `watch`) - Pi already does the hard part
(durability, retries, crash recovery); this ticket is the HTTP-shaped
surface over it, plus the one new piece Pi has no primitive for: turning
`session.watch()`'s push-based view into an SSE stream.

Done when: an authenticated message gets an answer in sync and async mode,
a retried request id does not run twice, a stopped run ends cleanly, and
the stream shows tool and final events.

## Spike: findings (reset isolation)

The ticket calls this out explicitly, and the architecture plan lists it
as an open risk (section 4: "Unverified: that the model never sees
pre-reset entries... checked in Phase 0") - checked here, since M1.4's own
Phase 0 didn't cover it.

Built the real `IrisChannel.submitMessage`/`waitForMessage`/
`resetConversation`/`getHistory` RPC methods first (needed for this spike
*and* for the rest of this ticket anyway), then drove them directly
against a real `IrisChannel` Durable Object in Miniflare
(`test/workerd/run-reset-isolation.mjs`, kept as a permanent regression
test, not a throwaway):

1. Submitted a distinctive fact ("The secret word is XYLOPHONE-42.").
   Confirmed it's in the pre-reset transcript.
2. Called `session.reset()`.
3. Read `messages()` immediately: one entry, `{ kind: "pi.reset", ... }`,
   no `.model` content at all - nothing for a model to see.
4. Submitted a new message asking about the secret word, waited for it to
   settle, read `messages()` again: 4 entries total (the reset marker, the
   new user message, and the turn's own entries) - **none of them contain
   the pre-reset fact.**

The stub model answers the same scripted text regardless of input, so the
real check isn't what it replied - it's `messages()`'s own content, since
`EntryRecord.model` is literally defined as "messages contributed to model
context." If `messages()` excludes pre-reset entries (it does), so does
whatever Pi builds the next request from, by construction.

**Conclusion: reset isolation holds.** `GET /sessions/:id/history` mapping
straight to `session.messages()` is safe - it is already scoped to "since
the newest reset" by Pi itself, no extra filtering needed on Lite's side.

## The SSE stream: a real design gap Pi doesn't fill

Pi's own `session.watch()` gives a `WatchHandle<ConversationView>` -
callback-based (`start(listener)`, `stop()`), not a stream or async
iterator, and `ConversationView` is pi's own structural view (the
transcript window plus `docs["pi.live"]`), not core's five event kinds
(`thinking`, `status`, `tool`, `final`, `file`). There is no 1:1 mapping
to port from core; this is new design work.

`src/stream.ts`'s `diffView(previous, next)` compares two consecutive
`ConversationView`s and emits core's kinds from what changed:

- `status`: `docs["pi.live"].run` starts or ends (plus `runFailure` if it
  ended without an answer).
- `thinking`: `docs["pi.live"].generation.message`'s thinking content grew
  - emits the delta, not the whole thing again.
- `tool` / `file`: a `docs["pi.live"].tools` slot's status or output
  changed. A file tool (`read`/`write`/`edit`/`ls`/`grep`/`delete`) is
  `file`; anything else is `tool`. This is a Lite-specific split core
  doesn't have (core has no file tools behind its own stream); it's a
  reasonable reading of the ticket's five kinds, not a byte-exact replay
  of a core implementation that doesn't do this split.
- `final`: a new transcript entry appears whose `.model` includes an
  assistant-role message - the run answered.

`IrisChannel.streamEvents()` builds the actual `ReadableStream<Uint8Array>`
server-side (inside the Durable Object, where `session.watch()` lives),
SSE-encoding each `diffView` result and writing a `:ping` comment every 15
seconds; `router.ts`'s stream route just sets the right headers and
returns whatever `ReadableStream` the RPC call hands back. Durable Object
RPC supports returning a bare `ReadableStream` across the boundary - proved
by the real workerd test in phase 4 actually reading chunks off it, not
just by it compiling.

## Phase 2: sync message route

- `src/messages.ts`: `DEFAULT_MESSAGE_TIMEOUT_MS` (120s, matching core's
  own default), `OPERATION_PEEK_TIMEOUT_MS` (50ms - long enough that an
  already-settled operation reliably answers, short enough to never
  meaningfully block a non-blocking peek).
- `IrisChannel.submitMessage`/`waitForMessage`: `submit()` durably (the
  `operationId` is the caller's `X-Iris-Request-Id`, so a retried request
  id is a no-op, per pi-durable's own idempotency guarantee - nothing Lite
  has to build itself), then `wait()` bounded by the timeout; the router
  turns a timeout (the wait's `AbortSignal` firing) into `504`, matching
  core. The run itself isn't stopped by a timed-out wait - it keeps going,
  readable later.
- `POST /sessions/:id/message` wired into `router.ts`, touches the
  registry (`touchSession`), uses the shared error shape and bearer auth.
- Docs/CHANGELOG land here - this is where real behavior starts.

## Phase 3: async mode + operations endpoint

- `wait: false` in the body skips the `wait()` call entirely and answers
  `202` with `{ operationId }` right after `submit()` accepts it.
- `IrisChannel.getOperation`: a non-blocking peek. Checks `pending()`
  first (still queued/running - cheap, no waiting); if not pending, a
  short bounded `wait()` picks up an already-settled result. An id this
  object has never heard of (typo, wrong session) falls through to
  `pending` too - an honest "don't know" rather than a crash, since there
  is no "does this operation id exist at all" query on `PiHarness` to ask
  first.
- `GET /sessions/:id/operations/:opId` wired into `router.ts`.

## Phase 4: the SSE stream route

- `src/stream.ts` (the design above) + `IrisChannel.streamEvents()`.
- `GET /sessions/:id/stream` in `router.ts`: sets
  `Content-Type: text/event-stream`, `Cache-Control: no-cache`, wraps the
  RPC's `ReadableStream` in a `Response`.
- A real workerd test (`test/workerd/run-messages.mjs`, see phase 6) opens
  the stream, submits a message on the same conversation, and reads actual
  `tool`/`final` SSE frames off the response body - proving the
  RPC-returns-a-ReadableStream design actually works at runtime, not just
  in the type checker.

## Phase 5: history, stop, reset, inject-turn

- `GET /sessions/:id/history` → `IrisChannel.getHistory()` (`messages()`),
  mapped to core's `log.jsonl` entry shape as closely as pi's own entry
  shape allows (pi's entries aren't line-oriented JSONL to begin with, so
  this is a shape translation, not a format port).
- `POST /sessions/:id/stop` → `IrisChannel.stopConversation()` (`abort()`).
- `POST /sessions/:id/reset` → `IrisChannel.resetConversation()`
  (`reset()`); no handoff note by default, matching the plan's decision.
- `POST /sessions/:id/inject-turn`: **a flagged, deliberate simplification,
  not a full port of core's semantics.** Core appends a silent file-log
  entry with no model call at all. `PiHarness`'s own surface has no
  "append an entry, don't run" primitive - only `submit()`/`prompt()`,
  which always start a run when the session is idle. The one way to
  append without running is pi-durable's raw `Session.commit(tx => ...)`
  / `tx.appendEntry()`, which needs a branded `ConversationId` (not the
  plain string `PiSessionId` the harness surface uses) with no documented,
  verified conversion between them available in the time budget for this
  ticket - risking a subtly wrong cast felt worse than a clearly-labeled
  gap. So for now, `IrisChannel.injectTurn()` submits the note as a real
  (fast) turn under its own entry kind
  (`entry: { kind: "iris.inject-turn", data: { text } }` via
  `PiSubmitOptions.entry`), visible in history exactly like core's
  `[team]: ...` convention - but, unlike core, the model *does* see it and
  may respond. Flagged for the coordinator/user to decide: accept this as
  is, or follow up with the raw commit API once the `ConversationId`
  conversion is confirmed safe.

## Phase 6: the real workerd test tying it together

`test/workerd/run-messages.mjs`: a real `IrisChannel`/`IrisWorkspace` pair
in Miniflare, driven entirely over HTTP (through the real Worker, same
style as `run-sessions.mjs`) - sync message, async message + polling the
operation, the stream delivering real frames, stop, reset, inject-turn.
Added to `test/workerd/package.json`'s combined `test` script alongside
the existing three scripts.
