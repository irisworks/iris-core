---
title: Iris Lite - Sessions API
description: Creating, listing, messaging and deleting conversations through the sessions API.
---

# Sessions API

Every route needs a bearer token (`Authorization: Bearer <IRIS_API_TOKEN>`)
except `GET /health`. See [Installing Iris Lite](iris-lite-install) for where
`IRIS_API_TOKEN` comes from, and [Configuration](iris-lite-configuration) for
every variable and secret.

Every conversation has a row in a shared registry, so the Worker can list,
look up and update them without reading each conversation's own object.

- `POST /sessions` (optional `userId`, `title`, `metadata`) creates one and
  returns `{ id }`. `GET /sessions` lists them newest-active-first, paged with
  a cursor (`?limit=&cursor=`). `GET /sessions/:id` reads one; `PATCH
  /sessions/:id` changes `title` and/or `metadata` - a field left out of the
  request body is left untouched, and `metadata` merges onto the existing
  value rather than replacing it.
- `DELETE /sessions/:id` wipes the conversation's whole object - its
  transcript, chat memory and files all go with it - then removes the
  registry row. A delete that is interrupted partway (a crash, a redeploy)
  leaves the row marked `deleting`; the next time anyone lists sessions, it
  is finished automatically before the page is returned.
- `POST /sessions/:id/message` (`{ text }`) sends a message. `X-Iris-Request-Id`
  is the idempotency key, so retrying the same request never runs the turn
  twice. By default it waits for the answer and answers `504` if that takes
  too long - the turn keeps running regardless, so a timed-out wait doesn't
  mean a lost answer. `{ wait: false }` answers right away with the operation
  id instead; `GET /sessions/:id/operations/:opId` reads the result once it's
  ready. Every answered turn updates the session's place in the list, whether
  or not Langfuse tracing is on.
- `GET /sessions/:id/stream` follows the conversation live, as server-sent
  events: `thinking`, `status`, `tool`, `final` and `file` kinds, with a
  `:ping` every 15 seconds so the connection stays open. There's no replay -
  a reconnect sees only what happens from then on, not what it missed.
- `GET /sessions/:id/history` reads the transcript since the newest reset.
  `POST /sessions/:id/stop` aborts whatever is running; `POST
  /sessions/:id/reset` starts a fresh context - older messages stay stored,
  but the model (and this route) never sees past the reset. `POST
  /sessions/:id/inject-turn` (`{ text }`) adds a note to history without the
  caller waiting on a full turn's answer - though the agent does see it and
  may respond, unlike a purely silent note.
- `POST /sessions/:id/attachments` (raw body, `X-Filename` header) stores an
  upload under `/workspace/attachments` and returns its path. See
  [Files](iris-lite-files) for the size caps and naming rules.

Every response carries an `X-Iris-Request-Id` header (the one you send, if it
is up to 64 letters, digits, `_` or `-`, or a generated one). An unexpected
error answers a generic message with that id, and the detail goes to the
Worker's logs - check them if a response looks like `internal_error`.
