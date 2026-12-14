# M1.7: SessionRegistry and sessions CRUD with the delete state machine — plan

Ticket: IRIS-229. Blocked by M1.4 (already merged). Not blocked by M1.6,
M1.8 or M1.10 - this builds independently of those. Plan: sections 4 and 5,
decisions 7 to 11; Appendix C.

## What this ticket is

The conversation object (`IrisChannel`) owns the chat; this ticket builds the
registry that is a derived index of it, in `IrisWorkspace`:

- A `sessions` table and a small `SessionRegistry` class over it - not a
  framework, just `upsert`/`touch`/`list`/`get`/`markDeleting`/`remove`.
- Five routes: `POST /sessions`, `GET /sessions`, `GET /sessions/:id`,
  `PATCH /sessions/:id`, `DELETE /sessions/:id`.
- The delete state machine: mark the row `deleting`, wipe the conversation's
  whole object (`ctx.storage.deleteAll()`), cancel its schedules (a hook
  M2.10 fills in), remove the row - and a crash in the middle gets finished
  later, not left half-done forever.

Message-handling routes (`POST /sessions/:id/message`, `/stream`, `/history`,
`/stop`, `/reset`) are M1.8's job, not this ticket's - M1.8 is explicitly
blocked by this one needing the registry to exist first. The `/attachments`
route already exists (built ahead of schedule); this ticket does not touch it.

Done when: create, list (paged), get, patch and a delete that leaves nothing
behind are all covered by tests, including a crash mid-delete being finished.

## Two corrections to the ticket's literal wording

**`integrations` is not core's `Session.integrations`.** The ticket says rows
store "JSON in core's `Session` shape." Core's `integrations` sub-shape is
`{ slack: {...}, email: {...} }` - Slack/email-specific, and doesn't fit
Lite's actual transports (`telegram`/`api`). Storing it as an open
`Record<string, unknown>` instead: same idea (per-transport integration
data), without reusing a sub-interface that doesn't describe Lite's world.
`metadata` is already an open bag in core too, so that one really does carry
over directly.

**The registry needs a seventh method.** The ticket lists `upsert`, `touch`,
`list`, `get`, `markDeleting`, `remove` - but the routes it also asks for
include `PATCH /sessions/:id` (title, metadata), which needs somewhere to
live. Added `patch` to `SessionRegistry`: it is exactly as much "just the SQL
row" as the other six, so it stays in the same class rather than forcing the
orchestration layer to hand-write an UPDATE.

## What core has no precedent for

Checked core's actual session routes and session-model code before
designing this. Three things here are new, not ported:

- **Pagination.** Core's `GET /sessions` returns every row, unpaged. The
  plan asks for cursor paging by `last_active_at`; core has nothing to
  mirror. Design: order by `last_active_at DESC, id DESC` (the id breaks
  ties between same-millisecond rows), cursor is an opaque encoding of the
  last row's `(last_active_at, id)`, one indexed query with `LIMIT n+1` to
  know if there is a next page.
- **`DELETE /sessions/:id`.** Does not exist in core at all - core's
  single-process, file-based model never needed to tear down a whole
  conversation's storage. This is new design work for Lite specifically,
  because Pi itself has no session-delete primitive.
- **The delete state machine itself.** No `status` column, no soft-delete,
  nothing to port. Design, settled here:
  - `DELETE /sessions/:id` on an `active` row: mark it `deleting`, call the
    target `IrisChannel`'s own `deleteConversation()` (just
    `ctx.storage.deleteAll()` - already wipes pi's tables, chat memory and
    the workspace files, since they all live in that one object), run the
    schedules-cancellation hook (a no-op function for now - M2.10 fills in
    its body), then remove the registry row.
  - Retrying `DELETE` on a row already `deleting` repeats the same sequence.
    `ctx.storage.deleteAll()` is idempotent (wiping an empty object is a
    no-op), so this is safe whether the first attempt partly succeeded or
    not.
  - Crash recovery: `listSessions()` finishes any `deleting` row it finds
    before returning a page, by running the same wipe-then-remove sequence.
    A list call is the natural, frequent "wake" the ticket's own wording
    points at ("finished on the next touch or wake") - no new alarm or wake
    hook needed on `IrisChannel` itself for this ticket's scope.

## Phase 2: `SessionRegistry`, the row class

- `src/session-registry.ts`: the `sessions` table (`id` PK, `transport`,
  `external_key`, `title`, `user_id`, `created_at`, `last_active_at`,
  `status`, `integrations` and `metadata` as JSON text), an index on
  `last_active_at`, and `UNIQUE(transport, external_key)` - SQLite treats
  multiple `NULL`s in a unique column as distinct, so API sessions (no
  `external_key`) never collide with each other or with Telegram's.
- Methods: `upsert`, `touch`, `list` (paged), `get`, `patch`, `markDeleting`,
  `remove`. Id validated against `^[A-Za-z0-9_-]{1,128}$`; `userId` against
  `SESSION_USER_ID_RE` (already imported elsewhere in `iris-lite` from
  `@irisworks/iris-runtime/transport-types` - reused, not redefined).
- Tested with a `node:sqlite`-backed fake storage object, the same pattern
  `test/node-workspace.ts` already uses for `@cloudflare/computer`'s
  `Workspace` - real SQL, plain Node, no Workers runtime needed. Covers
  create/upsert (including the unique constraint), paging (first page, next
  page, empty list, stable order), get, patch's merge semantics.
- Unwired - nothing calls it from a route yet. `docs-not-needed` /
  `changelog-not-needed` on this phase's PR.

## Phase 3: four of the five routes

Create, list, get, patch - not delete. `DELETE /sessions/:id` only makes
sense once the orchestration it needs exists, so it lands with phase 4
instead, alongside the delete state machine itself.

- `IrisWorkspace` composes `SessionRegistry` and adds `createSession`,
  `listSessions`, `getSession`, `patchSession`.
- **A real RPC-boundary finding, not anticipated when this phase was
  planned**: `SessionRow`'s `metadata`/`integrations` are `Record<string,
  unknown>` internally (any JSON value a caller supplies), but
  `Record<string, unknown>` crossing a Durable Object RPC boundary silently
  collapses that method's whole return type to `never` - Cloudflare's own
  `Serializable<T>` check (in `@cloudflare/workers-types`) fails on
  `unknown`, and `never` happens to satisfy any other type silently, so
  three of the four methods compiled fine despite being wrong; only
  `listSessions` surfaced a hard error, because its caller destructures
  `.sessions`/`.nextCursor` directly instead of just passing the value
  through. Fixed by introducing a `SessionWire` type at the RPC boundary -
  `metadata`/`integrations` as JSON text, not parsed objects - with
  `IrisWorkspace` converting to/from it; `SessionRegistry` itself keeps
  working with real objects internally, since it is a plain class, never
  itself RPC-wrapped.
- `router.ts`: `/sessions` and `/sessions/:id` (a regex, alongside the
  existing `/sessions/:id/attachments` one), through the bearer-auth gate,
  answering with the shared error shape. `POST /sessions` returns `{ id }`;
  the rest return the full row, JSON-friendly (timestamps as ISO strings).
- `PATCH`'s merge: `title` and `metadata` are each only touched if the
  request body actually includes that key at all (an omitted key leaves the
  stored value untouched) - mirrors core's `mergeSessionPatch`, which this
  phase's tests check explicitly, not just "merge what's provided."
- Docs and CHANGELOG land here - this is where the behavior goes live.

## Phase 4: `DELETE /sessions/:id` and the delete state machine

- `IrisChannel.deleteConversation()`: `ctx.storage.deleteAll()`.
- `IrisWorkspace.deleteSession(id)`: the orchestration described above -
  `markDeleting`, call the channel, the schedules no-op hook, `remove`.
- `listSessions()` updated to finish any stale `deleting` row first.
- `router.ts`: `DELETE /sessions/:id`, the fifth and last route.
- Tested with fakes for both pieces (a fake registry over `node:sqlite`, a
  fake channel stub that just records whether `deleteConversation()` was
  called) - proves the orchestration's sequence and idempotency without
  needing a real Durable Object yet.

## Phase 5: the real workerd test

The genuinely hard-to-fake part: does `ctx.storage.deleteAll()` really wipe
a real Durable Object's storage, and does the crash-recovery path really
work when the object has actually restarted? A `node:sqlite` fake cannot
prove this - it needs a real Durable Object.

`iris-lite/test/workerd/`: a separate directory with its own `package.json`
(so Miniflare stays out of the main package's dependencies and lockfile,
same reasoning as `iris-runtime/test/workerd/`), running real `IrisChannel`/
`IrisWorkspace` bindings in Miniflare. Proves: a session created through
`POST /sessions`, deleted through `DELETE /sessions/:id`, leaves the
registry row gone and the conversation object's own storage genuinely
empty; and a row left `deleting` by a simulated crash (set directly, without
finishing the wipe) is cleaned up by the next `listSessions()` call. Wired
into the `iris-lite` CI job.
