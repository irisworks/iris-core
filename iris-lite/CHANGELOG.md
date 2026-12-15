# Changelog

## [Unreleased]

### Added

- `iris-lite/` skeleton: the `@irisworks/iris-lite` package, an empty Worker, the
  thin template end users deploy from, and the `iris-lite` CI job (M1.1).
- Bearer auth on every route except `GET /health` and `POST /telegram/webhook`
  (that one gets its own secret-header check in M2.5): `Authorization: Bearer
  <IRIS_API_TOKEN>`, compared in constant time. Without `IRIS_API_TOKEN` set,
  every route but `/health` answers 503 instead of running open. One shared
  JSON error shape, `{ error: { code, message }, requestId }`, with
  `X-Iris-Request-Id` echoed back on every response (M1.5).
- The `iris` extension (M2.1): the system prompt as three sections, `constitution`
  (Lite's own text, replaceable by the workspace's `constitution_override` setting),
  `channel` (the transport's prompt profile; Telegram's, or a short default for the
  API) and `skills` (left out until skills exist). `IrisWorkspace` gets a `settings`
  table with `getSetting` / `setSetting`.
- Memory (M2.2): three layers the agent changes only through a `memory` tool
  (`scope` global, chat or user; `action` read, append or replace). Global and user
  memory live in `IrisWorkspace`, chat memory in the conversation's own object, so
  deleting a chat deletes its chat memory. A `memory` prompt section shows all
  three. Each layer holds at most 8 KB: a write over that is refused with a message
  telling the agent to rewrite it shorter. Global memory is seeded once. Telegram
  conversations use the user layer `owner`; a conversation with no user has no user
  layer.
- Files (M2.3): each conversation has a workspace at `/workspace` in its own object's
  SQLite, and the agent gets `read`, `write`, `edit`, `ls`, `grep` and `delete` tools.
  One file can be at most 25 MB and all files in a conversation at most 100 MB; a
  write over a cap is refused and changes nothing, and a write that takes the
  workspace past 80% says so in the tool result. `POST /sessions/:id/attachments`
  (raw body plus `X-Filename`, percent-encoded if it has non-ASCII characters) stores an
  upload under `/workspace/attachments`; the name is cut to its base name and never
  overwrites an earlier upload. Deleting a
  conversation's object deletes its files. No R2 spill yet: the package's R2 mount is
  read-only.
- Langfuse tracing (M2.4): when `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` are set,
  every answered turn sends one trace named `iris-turn` to Langfuse, in the same shape as
  the self-hosted runtime's (the conversation as the session, one generation per model
  call with tokens and cost, one tool observation per tool call), so existing dashboards
  and Pupil keep working. It is built from the conversation's transcript when the turn
  ends and sent right after the answer is delivered (the next message waits for it at most
  2 seconds); a Langfuse outage never changes a reply. `LANGFUSE_CAPTURE_IO=false` leaves out every prompt, reply and tool payload. A turn
  that ends in a model error is not traced yet.
- Encrypted secrets (M1.6): `IrisWorkspace` gets a `secrets` table, keyed from
  `IRIS_ENCRYPTION_KEY` (a base64 string of exactly 32 random bytes) with
  WebCrypto AES-GCM, a fresh random IV per write, and the secret's own name as
  additional authenticated data. `set`/`get`/`delete`/`list`; `list()` is
  metadata only (never a value, an iv, or a ciphertext) and flags a row that
  no longer decrypts under the current key as `decryptable: false`, rather
  than failing. Nothing in the plain `settings` table ever holds a key or a
  value.
- Sessions (M1.7): a `sessions` table in `IrisWorkspace`, a derived index of the
  conversation objects - `POST /sessions` (optional `userId`, `title`, `metadata`;
  returns `{ id }`), `GET /sessions` (paged by activity, newest first), `GET
  /sessions/:id` and `PATCH /sessions/:id` (title and/or metadata; an omitted field
  is left untouched, metadata merges onto the existing value), and `DELETE
  /sessions/:id` (wipes the conversation's whole object - transcript, chat
  memory, files - then removes the registry row; a crash mid-delete leaves
  the row `deleting`, finished automatically the next time sessions are
  listed).
- `POST /sessions/:id/message` (M1.8): sends a message to the conversation.
  `X-Iris-Request-Id` is Pi's own idempotency key, so a retried request never
  runs the turn twice. Sync (default) waits for the answer and answers `504`
  on timeout - the run itself keeps going in the background either way.
  `{ wait: false }` answers `202` with the operation id immediately instead;
  `GET /sessions/:id/operations/:opId` reads its result once it settles. A
  turn's end always touches the session's registry row (`last_active_at`),
  and traces to Langfuse too when configured.
- `GET /sessions/:id/stream` (M1.8): server-sent events of the conversation's
  live view - `thinking`, `status`, `tool`, `final` and `file` kinds, with a
  `:ping` every 15 seconds. No replay: a reconnect starts from the current
  view, same as core's own stream route.
- `GET /sessions/:id/history` (M1.8): the transcript since the newest reset,
  mapped to core's `log.jsonl` shape. `POST /sessions/:id/stop` aborts the
  in-flight run; `POST /sessions/:id/reset` starts a fresh context (old
  entries stay stored behind the reset marker; nothing after it leaks into
  what the model sees - checked against a real Durable Object, not just
  trusted from Pi's docs). `POST /sessions/:id/inject-turn` appends a note
  visible in history, like core's `[team]: ...` convention - unlike core,
  this one submits as a real (fast) turn, so the model does see it; `PiHarness`
  has no "append, don't run" primitive on its own surface, a gap flagged for
  a possible follow-up.

### Changed

- Every response now carries `X-Iris-Request-Id` (the caller's if it is up to 64
  letters, digits, `_` or `-`, otherwise a fresh one), not only errors, and a
  request makes one id instead of three. An unexpected
  error answers `{ error: { code: "internal_error", message: "internal error" } }`
  and logs the detail with the request id, instead of returning the raw error
  text. The stub model answers every turn, not just the first. Optional
  settings (`TELEGRAM_BOT_TOKEN`, `IRIS_MODEL_PROVIDER`, `IRIS_MODEL_API_KEY`,
  `IRIS_MODEL`) are typed as optional. CI also checks that the Worker bundles.
