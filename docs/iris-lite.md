---
title: Iris Lite
description: Iris running as a serverless Cloudflare Worker, with no server to manage.
---

# Iris Lite

Iris Lite is a second way to run Iris: instead of a server you keep running
yourself, it deploys to Cloudflare as a Worker and scales on its own.

It lives in `iris-lite/` in the `iris-core` repository, as its own package
(`@irisworks/iris-lite`) with its own CI job, separate from the self-hosted
`iris-runtime` product. It does not replace the self-hosted install.

This page will grow as each build milestone lands. For the full plan —
architecture, decisions, and the phased build order — see
[the Iris Lite architecture and build plan](https://github.com/irisworks/iris-core/blob/main/docs/plans/2026-12-10-iris-lite-architecture-and-build-plan.md)
on GitHub.

## What the model is told

Each conversation runs the `iris` extension, which builds the system prompt
from sections. The text of every section is the same for the same state (no
timestamps, no random ids), so a section that has not changed adds nothing to
the conversation.

- `constitution`: who Iris is and its rules, written for a Worker with no shell
  and no local disk. Setting `constitution_override` in the workspace settings
  replaces it; a blank value means "not set".
- `channel`: formatting rules for where the chat happens. Telegram conversations
  get Telegram's rules; others get a short API default.
- `memory`: the agent's persistent notes, in three layers. Global memory is shared
  by every conversation, chat memory belongs to one conversation, and user memory
  belongs to one user (a Telegram conversation uses the owner's; a conversation
  with no user has no user layer). The agent changes them only with the `memory`
  tool. Each layer holds at most 8 KB, and a write over that is refused with a
  message asking the agent to rewrite the layer shorter. Memory survives a reset
  of the conversation; deleting the conversation deletes its chat memory.
- `skills`: left out until skills exist.

## Optional shell sandbox

Set `IRIS_SANDBOX_ENABLED=true` to offer the `bash` tool. Each conversation runs
commands in its own Cloudflare Linux container, with outbound Internet disabled.
The container does not share files with the conversation workspace or receive
Iris credentials. Its filesystem is separate and may be lost when Cloudflare
stops the container. Commands run for at most 30 seconds and return at most
32 KiB of output. The safety policy refuses commands it denies or marks as
requiring approval; shell approvals are not supported yet.

The included image provides Bash, Git, Python, curl and Node.js. The command
shell starts in `/workspace`, which belongs only to the container; it is not the
conversation's file workspace.

The sandbox uses Cloudflare Containers, so deployments that enable this
capability need a Workers Paid plan. Local development with the container
requires a Docker-compatible engine to build and run the image. Set
`IRIS_SANDBOX_ENABLED` to `"true"` in the Worker's `vars` configuration to
enable the tool; its default is `"false"`.

## Files

Each conversation has its own workspace at `/workspace`, stored in the
conversation's own Durable Object, so deleting a conversation deletes its files.
The agent works on it with `read`, `write`, `edit`, `ls`, `grep` and `delete`.

- One file can be at most 25 MB, and all the files in a conversation at most
  100 MB. A write over a cap is refused, nothing changes, and the agent is told
  to delete what it no longer needs. When a write takes the workspace past 80%,
  the tool result says so.
- Nothing is deleted automatically: the agent frees space itself, and can save a
  summary to memory first.
- `POST /sessions/:id/attachments` (bearer token, raw body, `X-Filename` header)
  stores an upload under `/workspace/attachments` and returns its path. Send
  non-ASCII names percent-encoded (`r%C3%A9sum%C3%A9.pdf`). The name is cut to its
  base name, and an upload never overwrites an earlier one.
- Files stay in SQLite for now. Cloudflare's R2 mount is read-only, so files
  larger than the caps are not supported yet.

## Sessions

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

## Models

Bring your own key is the default; Workers AI is the no-key-needed option.

- `IRIS_MODEL_PROVIDER` is `anthropic` (the default), `openai` or
  `workers-ai`. `IRIS_MODEL_API_KEY` is required for the first two, ignored
  for the third. `IRIS_MODEL` optionally overrides each provider's default
  model id.
- Calls go through Cloudflare AI Gateway via the `AI` binding - confirmed
  against a real account to genuinely forward the key and to answer a
  missing-key request with an explicit error, never a silent charge.
- With `anthropic`/`openai` and no key resolved, a turn fails cleanly with a
  `model_key_missing` error - never a quiet fallback to Workers AI.
- `PUT /config/model` (`{ provider, apiKey?, model? }`) changes it without a
  redeploy: `provider`/`model` land in the plain settings, the key goes
  through the encrypted secrets store as `model-api-key` - never the plain
  table. The response reports which key source is active (`env`, `api` or
  `missing`), for later use by `/setup/status`.
- The Workers AI path defaults to a tool-calling-capable model
  (`@cf/openai/gpt-oss-120b`, confirmed against the account), and a
  conversation on it is told to mention, once, that it is the limited,
  no-key-needed option.

## Schedules

Reminders and recurring events live in the workspace object, fired by one alarm that
is always set to the earliest due event. They have core's three types:

- `immediate`: delivered as soon as it is added.
- `one-shot`: delivered at an ISO 8601 time with an offset, such as
  `2026-07-20T17:00:00+05:30`.
- `periodic`: a standard 5-field cron and an IANA timezone (for example
  `0 9 * * 1-5` in `Asia/Kolkata`). Clock changes are followed, so 09:00 stays 09:00.

A fired event arrives in its conversation as a message, `[EVENT:<id>:<type>:<info>] <text>`,
as it does in the self-hosted runtime. The same event is never delivered twice, even if the
alarm is retried. If the Worker was down when an event was due, a one-shot fires late and a
periodic event fires once, then waits for its next future tick.

- A delivery that fails is tried again after 30 seconds, then 1 minute, 2 minutes and so on
  (at most an hour apart), and is given up on after 8 tries. A periodic event then moves
  on to its next tick.
- A conversation holds at most 100 events, and an event's text is at most 4000 characters.
- Core's `runAsTask` flag is not supported and is ignored.
- Deleting a conversation (`DELETE /sessions/:id`) removes its events too, so a deleted
  conversation is not revived by a later one.

Two ways to add an event:

- **The agent's `schedule` tool.** `create` takes `text` and either `at` (once, ISO 8601 with
  an offset) or `cron` (repeating, with `timezone`, UTC by default), `list` shows this
  conversation's events, and `cancel` takes an `id` from the list. The agent cannot see
  another conversation's events. The system prompt has no clock, so `list` and `create`
  report the current time, and the agent calls `list` before working out an `at`. Write the
  text as an instruction to the future self: it arrives as a message. The agent cannot
  schedule something that repeats more often than every 5 minutes.
- **`POST /event`** (bearer token) takes core's event shape as JSON, `immediate` included:

  ```json
  { "type": "periodic", "channelId": "<conversation>", "text": "post the standup reminder",
    "schedule": "0 9 * * 1-5", "timezone": "Asia/Kolkata" }
  ```

  It answers `201` with the new event's `id`, or `400` with the reason. A `one-shot` event
  takes `at`, and an `immediate` event needs only `type`, `channelId` and `text`. There is
  no minimum interval on this route, and it does not check that the conversation exists:
  an event for an unknown `channelId` starts a new, empty conversation when it fires.

## Telegram

Telegram pushes each message to `POST /telegram/webhook`. Cloudflare starts the Worker for it,
and an idle chat's conversation object sleeps until its next message, so the first message after
a long quiet may take a moment longer. The conversation sends its own reply, so it still goes out after a restart.

- **Only Telegram can post.** The route needs the `X-Telegram-Bot-Api-Secret-Token` header to match
  the webhook secret, stored as the encrypted secret `TELEGRAM-WEBHOOK-SECRET` (the setup call
  that registers the webhook sets it). With no secret stored, every request is rejected.
- **Only the owner is answered.** The owner is the `telegram_owner` setting
  (`{ "userId": 123, "chatId": 123 }`), and a message counts when it is from that user, in a private
  chat, a group or a topic. Anyone else, and every chat before the bot is claimed, gets no answer
  and no reply: the route still returns 200, so Telegram does not send it again.
- **Claiming the bot.** With `TELEGRAM_BOT_TOKEN` set, call `POST /telegram/claim` (bearer token).
  The Worker registers its own `/telegram/webhook` with Telegram (calling it again re-registers) and
  answers `{ "link": "https://t.me/<bot>?start=<token>" }`. Open the link and press Start: the first
  private chat to send a valid, unused token within 10 minutes becomes the owner and gets a short
  confirmation. A used or expired token does nothing, silently. The call answers 409 while the bot is
  claimed. `DELETE /telegram/claim` unclaims it so a new link can claim again; the webhook stays registered with Telegram. If you swap `TELEGRAM_BOT_TOKEN` for another bot's, the next claim call forgets the old owner.
- **Checking setup.** `GET /setup/status` (bearer token) answers
  `{ version, latestVersion, model: { provider, keySource }, telegram: { tokenSet, webhookSet, owner }, secrets: { undecryptable } }`.
  `keySource` is `env`, `api` (a stored `IRIS_MODEL_API_KEY` secret) or `missing`; `owner` is `claimed` or
  `unclaimed`. `latestVersion` is the newest `@irisworks/iris-lite` version on the public npm
  registry (cached for a few hours), or `null` if the registry cannot be reached or nothing is
  published yet.
- **One conversation per chat.** A private chat is `tg-<chatId>`, a group or supergroup with a
  negative id is `tg-n<number>`, and each forum topic adds `-<topic>`. It is registered as a
  session, so it appears in `GET /sessions` and `DELETE /sessions/:id` removes it.
- **Retries are safe.** Telegram's `update_id` is the operation id, so the same update sent twice
  is stored once. If the conversation cannot be reached, the route answers 500 and Telegram
  sends the update again.
- **Replies.** The answer is sent with the bot token (`TELEGRAM_BOT_TOKEN`) as formatted HTML, split into
  several messages if it is long, in order. The chat shows "typing" while the agent works. The bot token and any secret
  the agent has used are masked in every message sent. A send that fails with 429 or a server error is retried
  with a delay; any other error is logged and dropped. Delivery is at-least-once: after a crash an answer
  can arrive twice, but is not lost.
- **Commands.** `/reset` starts a new conversation, `/stop` stops the running work and `/compact`
  summarises the history. The model never sees them. A message sent while the agent is working joins
  that work after its current tool step.
- **Files.** A document, photo (the largest size), voice note, audio or video is downloaded by the
  conversation itself and saved under `/workspace/attachments`, with the same names and size limits
  as `POST /sessions/:id/attachments`. The agent gets a line with the file's name, type, size and
  path, then the caption. Voice notes are saved as files. Telegram only lets bots download files up to
  20 MB, so a larger file (or one over the workspace limits, or that fails to download) gets a short
  reply in the chat and nothing is sent to the agent. This needs `TELEGRAM_BOT_TOKEN`.

## Tracing (Langfuse)

Lite can send one Langfuse trace per turn, in the same shape as the self-hosted
runtime's, so existing dashboards keep working.

- It is off unless `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` are set on the Worker
  (the secret key with `wrangler secret put LANGFUSE_SECRET_KEY`, not as a plain variable). `LANGFUSE_ENABLED=false` switches it off even with keys.
- `LANGFUSE_HOST` (or `LANGFUSE_BASE_URL`) is the server, `https://cloud.langfuse.com`
  by default. `LANGFUSE_ENVIRONMENT` and `LANGFUSE_RELEASE` label the traces, and
  `LANGFUSE_TIMEOUT_MS` (5000 by default) bounds each request.
- Each trace is named `iris-turn`. The conversation is the Langfuse session, every model
  call is a generation with its tokens and cost, and every tool call is a tool
  observation with its input and result.
- `LANGFUSE_CAPTURE_IO=false` keeps names, timings, tokens and cost but sends no prompt,
  reply or tool payload.
- The trace is sent right after the answer is delivered, so it never delays a reply. The
  next message waits for the export for at most 2 seconds. A Langfuse outage never
  changes a reply.
- A turn that ends in a model error is not traced yet.

## Secrets

A user secret (a GitHub token, an email key) is an encrypted row in
`IrisWorkspace`, never a plain value in the `settings` table.

- Encrypted with WebCrypto AES-GCM, keyed from `IRIS_ENCRYPTION_KEY` - a
  base64 string of exactly 32 random bytes, set once at deploy. A fresh
  random IV per write, and the secret's own name as additional authenticated
  data, so a stored ciphertext cannot be moved to another name.
- Losing or changing `IRIS_ENCRYPTION_KEY` makes every stored secret
  unreadable. There is no rotation yet: keep a copy of the key, and re-enter
  secrets after a loss.
- `list()` never returns a value, an iv, or a ciphertext - metadata only. A
  row that no longer decrypts under the current key is flagged
  `decryptable: false` there, not treated as an error.
- Entry is only through the authenticated API (bearer token) - there is no
  drop-link page, since there is no web UI:
  - `PUT /secrets/:name` with `{ "value": "...", "proxyOnly": true, "agentReadable": false }`
    (the flags are optional; `proxyOnly` implies not `agentReadable`; a PUT replaces the whole row, flags included, so repeat them when rotating a value). `DELETE /secrets/:name` removes it.
  - `GET /secrets` lists names and flags; `GET /secrets/:name` returns the same plus `value`
    only for a row that is `agentReadable` and not `proxyOnly`.
- **The agent never sees a value.** Its `secrets` tool lists names and flags. Its `service_fetch`
  tool calls a bundled service (`github`, `resend`, `anthropic`, `openai`, `slack`, `deepseek`,
  `mistral`, with the same secret names as core, e.g. `GITHUB-TOKEN`) and adds the stored credential
  to the request itself. Only that service's own upstream is reachable, and redirects are not followed.
  When the secret is not set, the tool tells the user to set it with `PUT /secrets/<name>`.
- Every value the Worker injects is registered with core's redaction, and every tool result is
  masked (`[REDACTED-SECRET]`) before it enters the transcript. Redaction is best effort: a value
  the model transforms (base64, split across lines) is not caught, and a value shorter than 8
  characters is not tracked.
- The conversation routes (`POST /message`, `GET /operations/:id`, `GET /history`, `GET /stream`) and
  the Telegram reply mask the stored secret values too. The conversation reloads them from the
  workspace each time it answers (the stream at most every 5 seconds), because the masking list is
  empty again after the object wakes from hibernation. A secret split across two streamed
  `thinking` frames is not caught.

## Installing

`node scripts/install.mjs`, run from `iris-lite/`, is one command from a
Cloudflare account to a claimed Telegram bot.

- Sign in with a pasted Cloudflare API token (needs Workers Scripts Edit and
  AI Gateway Edit) - `wrangler login` is not required.
- Asks for the Telegram bot token and a model provider (`anthropic`,
  `openai` or `workers-ai`) with its key, and optionally a model id.
- Generates `IRIS_API_TOKEN` and `IRIS_ENCRYPTION_KEY` once; a re-run never
  regenerates either (that would orphan every secret already encrypted
  under the old key) - it checks `wrangler secret list` first and keeps
  what is already there. The two generated keys are printed once, at the
  end - save them, since Cloudflare never returns a secret's value again.
- Creates the AI Gateway (checks first, so a re-run never tries to create
  one that already exists), sets the Worker's secrets, and runs
  `wrangler deploy` - which also creates the Durable Objects and runs their
  migrations.
- Claims the Telegram bot and prints the `t.me` link as a scannable
  terminal QR code, then waits until it is claimed.
- `--dry-run` reports what it would do, without doing any of it.
- Safe to run again - that is also the upgrade path.

## Status

The Worker and its conversation and workspace objects work end to end: the sessions
API, real models, encrypted secrets, memory and file tools, Langfuse tracing, a Telegram
bot you can claim (with replies and files), secrets with `service_fetch`, and schedules. Every
route except `GET /health` requires a bearer token (`Authorization: Bearer <IRIS_API_TOKEN>`),
except the Telegram webhook, which checks its own secret header. Every response carries an
`X-Iris-Request-Id` header (the one you send, if it is up to 64 letters, digits, `_` or `-`, or a
generated one); an unexpected error returns a generic message with that id and the detail goes
to the Worker's logs. Still to come: the install and release work, skills and MCP, and the
control-plane routes.

The package builds (`npm run build`, shipping a `dist/` with type
declarations) and is no longer private, and the template deploys correctly
against a packed tarball of it (`npm pack` + `wrangler deploy --dry-run`,
checked in CI). It is not yet on npm: a second owner and 2FA on the
`@irisworks` scope need settling first (see `docs/RELEASING.md`), so
`npm install` against the real registry doesn't work yet. The Deploy button
itself is a later milestone.
