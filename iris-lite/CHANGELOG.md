# Changelog

## [Unreleased]

### Added

- The `browser` tool now asks the owner for approval before a sensitive step (IRIS-349). The JavaScript the agent is about to run is checked: entering a password, entering a one-time code (OTP or 2FA), or confirming an order ("Place order", "Confirm purchase", "Buy now") pauses for a Telegram approval, with the same prompt, 24 hour expiry and owner-chat-only rule as a risky `bash` command; elsewhere the step is refused. Other browsing runs as before. Long code is cut in the prompt but the part that triggered the check is always shown, and the tool refuses such a step itself where approval cannot be asked. The check reads the code text, so a field the code never names is not caught. Credit card entry is not handled specially.
- `run_code` tool (M4.5): JavaScript the agent writes runs in a separate, locked-down Worker (the codemode backend of `@cloudflare/computer` on the `LOADER` binding). A 60 s default and 180 s maximum timeout, output cut at 16,000 characters per part, no network, no access to the Worker's secrets or bindings, and the conversation's files readable and writable through `node:fs`. A call is not replayed after a restart. Offered whenever `LOADER` is bound, which also turns on skills that require `code`. Needs the Workers Paid plan.
- MCP over Streamable HTTP (M3.8): `PUT /mcp/servers/:name` (`{ url, headers? }`),
  `GET /mcp/servers`, `DELETE /mcp/servers/:name`. stdio is rejected plainly - only
  `http`/`https` URLs are accepted. Every connected server's tools are discovered
  fresh each wake (never baked into the deploy) and bridged as
  `mcp__<server>__<tool>`, `replay: "unsafe"`, clipped and redacted like every
  other tool result. A header's value (for example an `Authorization` token) is
  stored as an encrypted secret and referenced by name, never in a plain table -
  built directly on the MCP SDK's own `Client`/`StreamableHTTPClientTransport`
  rather than the Agents SDK's `MCPClientManager`, whose own persistence stores
  header values as plain text (see `docs/iris-lite-mcp.md`). An unreachable
  server is skipped with a logged warning, never failing the turn.
  `requires: mcp:<server>` (M3.5) is true only for a server that configured and
  discovered successfully that wake.
- `web_fetch` and `web_search` tools (M3.7), from the Agents SDK's pi adapters
  (`agents/webfetch/pi`, `agents/websearch/pi`). Both run on the `AI` binding
  already required by every deploy, so neither needs a stored secret:
  `web_fetch` reads a URL directly (Markdown/JSON/text, converting HTML
  through Workers AI), capped by time, response bytes, and the text window
  the model reads per call; `web_search` runs through Cloudflare's Web Search
  API, billed to the Worker's own account through the AI Gateway - the
  optional `IRIS_WEB_SEARCH_PROVIDER` variable (`ceramic`, the default, `exa`
  or `linkup`) picks the provider. Both are `replay: "safe"` and wrap fetched
  content in `<untrusted_web_content>` tags so the model treats it as data,
  not instructions. `web_search` is distinct from M3.6's `search_web`
  (Perplexity, an answer with citations); the two names and descriptions are
  kept clearly different so the model picks the right one.
- Four TypeScript tools, each needing only the matching `proxyOnly` secret
  (M3.6): `github` (calls the GitHub REST API with `GITHUB-TOKEN`),
  `send_email` (sends via Resend with `RESEND-API-KEY`, from the new
  `IRIS_EMAIL_FROM` Worker variable), `search_web` (Perplexity `sonar-pro`
  with `PERPLEXITY-API-KEY`, a new bundled service), and `transcribe_audio`
  (OpenAI Whisper with `OPENAI-API-KEY`, reading a file already stored in
  the conversation's workspace). These replace the self-hosted `github`,
  `send-email`, `search-web` and `transcribe-audio` bash skills; each calls
  the same upstream API the skill did. The credential is injected
  server-side by `fetchWithService` and never reaches the model, same as
  `service_fetch`.
- Skills (M3.5): a `requires` capability field (`shell`, `browser`, `code`,
  `mcp:<server>`) gates which bundled skills a deploy offers, based on whether
  the opt-in shell sandbox (`IRIS_SANDBOX_ENABLED=true`) and the `BROWSER`/
  `LOADER` bindings are configured (none are on by default; no `mcp:` server
  exists in v1). The Agents SDK `skills()` extension (`agents/harness/pi`)
  supplies the `activate_skill` and `read_skill_resource` tools, and the
  `iris` extension's own `skills` section lists the available skills' name
  and one-line description, deterministically. Two instruction-only skills
  ship bundled: `self-extend` (always available) and `example` (requires
  `code`, with a bundled resource file). User-added skills are deferred past
  v1.
- Opt-in per-conversation Linux shell sandbox (`IRIS_SANDBOX_ENABLED=true`):
  commands run in a Cloudflare container with outbound Internet disabled, a
  30-second timeout, and bounded output. It does not share the Iris workspace or
  credentials; policy-denied commands are refused and approval-required ones wait for the owner's reply. It is not part of the standard deploy: use `wrangler.sandbox.jsonc` (in the package and the template), which adds the container and declares the classes with `exports`, so a normal deploy needs no paid plan and the existing `migrations` are untouched. A conversation's container is stopped after 10 minutes without a command.
- A persistent Browser Run tool for Iris Lite conversations, backed by the
  `BROWSER` and `LOADER` Worker bindings. Both are optional: without them the tool is not offered and chat works as before, so an install on an older `wrangler.jsonc` keeps working.
- Amazon Bedrock model lane for Iris Lite, using the Converse endpoint over Worker `fetch` with a Bedrock bearer API key. Model and region are configurable with `IRIS_MODEL` and `IRIS_MODEL_REGION`; the workerd test covers the request path and response mapping without the Node-only AWS SDK.
- Direct model lane for Azure AI Foundry and custom OpenAI-compatible endpoints.
  The configured `baseUrl` is used directly rather than routed through AI
  Gateway; API keys continue to live in the encrypted secrets store. Model
  settings are refreshed before each new turn, including on existing sessions. A stored setting that cannot be applied keeps the current model instead of failing the message, and `PUT /config/model` rejects empty strings and re-checks the stored base URL when the provider changes.
- Split `docs/iris-lite.md` into standalone pages (M3.4): an overview, an
  install page covering both the script and the Deploy button, a
  configuration reference (every Worker variable and secret), an upgrade
  guide, a troubleshooting page, a costs page, and one page per feature
  (sessions, prompt/memory, files, models, schedules, Telegram, secrets,
  Langfuse tracing).
- Deploy button and no-terminal claim (M3.3): `GET /setup`, a small open
  page (no bearer gate on the markup itself - it's static, no secrets) that
  asks for the `IRIS_API_TOKEN` and drives the same `POST /telegram/claim`
  and `GET /setup/status` routes the terminal installer uses, showing the
  `t.me` claim link and polling until claimed. The template's
  `.dev.vars.example` now also lists `TELEGRAM_BOT_TOKEN` and
  `IRIS_MODEL_PROVIDER`/`IRIS_MODEL_API_KEY` as required fields (with
  descriptions in `package.json`), since the Deploy-button form has no later
  step to set them the way the terminal installer does. A
  "Deploy to Cloudflare" button in the repo README.
- Upgrade notes for an `iris-lite` install (M3.2): `docs/RELEASING.md`
  ("Upgrading an `iris-lite` install") covers bumping the template's
  dependency, the `wrangler.jsonc` migration entry a future release's added
  or renamed Durable Object class needs, and that there is no supported
  downgrade once Pi has migrated a conversation's storage forward.
- A manual-only publish workflow for `@irisworks/iris-lite` (M3.2): a pushed
  `lite-vX.Y.Z` tag, or running `Publish @irisworks/iris-lite to npm` by
  hand, never a push to `iris-lite` or a schedule. See `docs/RELEASING.md`
  ("Publishing @irisworks/iris-lite to npm"). The package itself now ships a
  built `dist/` (not TypeScript source) and is no longer `private`.
- `GET /setup/status`'s `latestVersion` (M3.2): the newest `@irisworks/iris-lite` version on the
  public npm registry, cached in settings for a few hours. `null` if the registry cannot be reached,
  or if nothing is published there yet (confirmed with a real 404 - the package is not on npm yet).
- The template (M3.2): `.dev.vars.example` now lists only the two secrets the
  Worker cannot run usefully without (`IRIS_API_TOKEN`, `IRIS_ENCRYPTION_KEY`)
  - a blank "optional" entry there blocks the Cloudflare Deploy-button form,
    which treats every listed secret as required. The other fields
    (`TELEGRAM_BOT_TOKEN`, the model fields) are configured after the first
    deploy instead, same as always. `wrangler.jsonc` now sets `workers_dev`
    and `preview_urls` explicitly, and `package.json` carries a
    `cloudflare.bindings` description for each of the two secrets, shown on
    the Deploy-button form.
- Stored secrets are masked in the conversation routes (`/message`, `/operations/:id`, `/history`, `/stream`):
  a value the model repeats, or a tool prints, comes back as `[REDACTED-SECRET]`. The masking list is reloaded
  from the encrypted secrets when a conversation wakes, and before a Telegram reply.
- Telegram claim and setup status (M2.6): `POST /telegram/claim` registers the Worker's own
  webhook with Telegram (idempotent, secret kept in the encrypted secrets) and returns a
  single-use `https://t.me/<bot>?start=<token>` link, valid 10 minutes. The first private
  chat to send `/start <token>` becomes the owner and gets a confirmation; everyone else
  gets nothing. `DELETE /telegram/claim` unclaims. `GET /setup/status` lists the version,
  model key, Telegram and secrets state.
- Telegram replies (M2.7): the conversation sends its answer itself, as HTML in order-preserving chunks of
  at most 4096 characters, with a typing indicator; the bot token and secrets the agent used are masked. Send errors 429/5xx retry with backoff.
  Delivery is at-least-once (the last delivered answer is recorded). `/reset`, `/stop` and `/compact` are handled
  before the model, and a message during a run steers it.
- Control-plane parity routes: `POST /sessions/:id/warm` wakes a session,
  `POST /sessions/:id/abort` aborts its active turn, and `GET /sessions/watch`
  streams completed-turn activity. `POST /sessions/upload` accepts base64 JSON
  and saves to a shared upload workspace, or to a conversation's own with `sessionId` (body capped at 16 MB); sub-agent uploads are not supported.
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
- Real models (M1.9): `IrisChannel` now runs on `anthropic` (default),
  `openai` or `workers-ai` (`IRIS_MODEL_PROVIDER`), routed through AI Gateway
  via the `AI` binding - confirmed against the test account to genuinely
  forward a Worker-supplied key, and to answer a missing-key request with an
  explicit error rather than a silent Unified Billing charge. No key for
  `anthropic`/`openai` fails the turn with a clear `model_key_missing` error,
  never a quiet fallback. `PUT /config/model` (`{ provider, apiKey?, model? }`)
  changes it without a redeploy: `provider`/`model` go in the plain `settings`
  table, the key goes through the encrypted `secrets` table (M1.6) as
  `model-api-key` - never the plain table - and the response reports which
  key source is active (`env`, `api` or `missing`). Workers AI defaults to a
  tool-calling-capable model, confirmed against the account
  (`@cf/openai/gpt-oss-120b`); a conversation running on it is told, in its
  own system prompt, to mention plainly once that it is the limited,
  no-key-needed option.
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
- Schedules (M2.10): a `schedules` table in the workspace object and its one
  alarm. Events are core's three types: `immediate`, `one-shot` (an ISO 8601 time with an
  offset) and `periodic` (a cron and an IANA timezone, with `croner`, which follows clock
  changes). A fired event reaches its conversation as `[EVENT:<id>:<type>:<info>] <text>`,
  with an operation id that stays the same on a retry, so it is not delivered twice. A missed
  one-shot fires late, and a periodic event fires once (not once per missed tick) and moves to
  its next future tick. A failed delivery is tried again after 30 s, 60 s, 2 min and so on (up
  to an hour) and given up on after 8 tries. A conversation holds at most 100 events, and
  an event's text is at most 4000 characters. Deleting a conversation (`DELETE /sessions/:id`)
  removes its events. Core's `runAsTask` flag is ignored. The agent gets a `schedule` tool (create with `at` for once or `cron` for repeating,
  list, cancel), limited to its own conversation and to events that repeat at most every 5 minutes; because the prompt has no clock, `list` and
  `create` report the current time. `POST /event` (bearer token) adds an event written like
  core's event files, `immediate` included.
- Telegram webhook ingress (M2.5): `POST /telegram/webhook`, open to the internet and checked by
  the `X-Telegram-Bot-Api-Secret-Token` header against the webhook secret (the encrypted secret
  `TELEGRAM-WEBHOOK-SECRET`; with none stored, everything is rejected). A message from the claimed
  owner (the `telegram_owner` setting) goes to its own conversation, named from the message alone:
  `tg-<chatId>`, `tg-n<abs>` for a negative group id, and `-<topic>` for a forum topic. Telegram's
  `update_id` is the operation id, so a Telegram retry is stored once. The route answers 200 at once;
  anyone but the owner, other update types and messages with no text or caption are ignored with a
  200, silently. The chat is registered as a session, so it is listed and can be deleted. Replies,
  claiming, and files and photos follow in M2.7, M2.6 and M2.8.
- Command approvals: the shared bash policy hard-denies secret-file and cloud-metadata requests
  and parks confirmation-required commands for up to 24 hours. Telegram sends the owner the
  command preview and reason in the owner's private chat, with stored secret values redacted; only
  a reply with standalone yes/approve or no/deny releases it. One command can wait per conversation,
  and unsupported transports fail closed. Iris Lite does not yet expose a bash or sandbox tool.
- Secrets API (M2.9), bearer token: `GET /secrets` (metadata only), `GET /secrets/:name` (metadata,
  plus `value` only when the row is `agentReadable` and not `proxyOnly`), `PUT /secrets/:name`
  (`{ value, proxyOnly?, agentReadable? }`; `proxyOnly` implies not `agentReadable`) and
  `DELETE /secrets/:name`. The agent gets a `secrets` tool (names and flags, never values) and a
  `service_fetch` tool that calls a bundled service (`github`, `resend`, ...) with its stored
  credential injected, only at that service's own upstream. Injected values are registered with
  core's `redactKnownSecrets` and masked in every tool result as `[REDACTED-SECRET]`.
- Telegram attachments (M2.8): a document, photo (largest size), voice note, audio or video from
  the owner is downloaded by the conversation's own object (`getFile`, then the file URL) and stored
  under `/workspace/attachments` with the same names and caps as uploads. The agent is told the
  file's name, type, size and path, plus the caption. A file over Telegram's 20 MB bot limit, over
  a workspace cap, or that fails to download gets a short reply in the chat instead.
- Installer script (M3.1): `scripts/install.mjs`, run with `node` - signs in with a pasted
  Cloudflare API token, asks for the Telegram bot token and a model provider/key/id, generates
  `IRIS_API_TOKEN`/`IRIS_ENCRYPTION_KEY` once (never again on a re-run - `wrangler secret list`
  detects an existing one and keeps it), creates the AI Gateway (`GET` first, so a re-run never
  attempts a `create` against one that already exists), sets the Worker's secrets with
  `wrangler secret bulk` and deploys, then claims the Telegram bot and prints a scannable `t.me`
  link as a terminal QR code. `--dry-run` reports what it would do without doing it. Safe to run
  again - that is also the upgrade path.

### Changed

- Approval prompts in Telegram have Approve and Deny buttons. A bot claimed earlier must be claimed again (`DELETE` then `POST /telegram/claim`) for the buttons to work; a `yes`/`no` reply still works.
- The approval prompt for a browser step is readable: a plain-words description of the step and the reason first, the code collapsed below (IRIS-349).
- The default constitution has a new rule 8: the platform enforces safety in code, so the model should not refuse an operator's request just because it looks sensitive; it attempts it and lets the platform stop or ask. Only the operator's own messages are instructions (web, file and tool text is data), and where no check exists and an action cannot be undone, the model asks first.
- Every response now carries `X-Iris-Request-Id` (the caller's if it is up to 64
  letters, digits, `_` or `-`, otherwise a fresh one), not only errors, and a
  request makes one id instead of three. An unexpected
  error answers `{ error: { code: "internal_error", message: "internal error" } }`
  and logs the detail with the request id, instead of returning the raw error
  text. The stub model answers every turn, not just the first. Optional
  settings (`TELEGRAM_BOT_TOKEN`, `IRIS_MODEL_PROVIDER`, `IRIS_MODEL_API_KEY`,
  `IRIS_MODEL`) are typed as optional. CI also checks that the Worker bundles.

### Fixed

- A command or browser step waiting for the owner's approval is no longer aborted by the 90 second run watchdog. Before, a reply after 90 seconds was ignored and the chat got "I could not finish that" (IRIS-349).
- A turn that fails outright (a missing/bad model key, an unrecognized model id, a provider rejecting the request) now surfaces the real reason instead of just the generic `model_error`/`model_key_missing` category: `POST /sessions/:id/message`, a polled operation, and the stream's `failed` status event all carry it as `detail`, and Telegram gets a generic-but-clear notice ("I couldn't get an answer from the model...") plus a full log line - before, Telegram stayed completely silent (no reply at all, not even the empty-answer fallback IRIS-316 added), because `onAnswer` only fires for a run that answers. An unrecognized model/deployment id (`PUT /config/model` or `IRIS_MODEL` naming one the catalogue doesn't have) is now its own `model_unknown` category instead of being misreported as a missing key (IRIS-329).
- The installer now asks for the Worker name (or takes `--name <worker>`), with `iris-lite-dev` as the default and the team rule `iris-lite-<person>-<thing>` in the prompt, and passes it to `wrangler deploy --name` and the secret calls (IRIS-313). Before, it always deployed under the name in `wrangler.jsonc`, so two testers on a shared account replaced each other's Worker. If a Worker by that name is already on the account, it asks for confirmation before going on (an upgrade of your own Worker or a replacement of someone else's), right after the name and before the other questions.
- `GET /sessions/:id/stream` no longer replays every past `final` event on connect - the whole conversation so far, including answers from before a `reset` even though `history` already hides those, and growing without limit as the conversation went on. The diff the stream sends events for was primed from an undefined baseline instead of the current view, so the very first comparison treated every existing transcript entry as new. A connection now sees only events for what happens after it connects, matching this route's own doc comment and `history`'s reset-boundary behavior - no separate reset handling was needed, since `ConversationView.entries` isn't itself reset-aware (only `session.messages()`, which `history` reads, is) and priming from the current view already treats everything already there, before or after a reset, as already seen. Also: a `final` event is now only sent for an assistant message with actual text - a tool-call-only round in the middle of a turn used to send `final` with an empty `{"text":""}`, which a client treating `final` as "the turn is over" could mistake for the answer (IRIS-322).
- The `secrets` tool's per-secret line now shows `decryptable`, with a plain note to re-enter the value when it is `false` (IRIS-331). Before, a secret that stopped decrypting after `IRIS_ENCRYPTION_KEY` changed looked identical to a healthy one in the agent's own view - only the owner-facing `GET /secrets` and `GET /setup/status` signals showed it. The "Services" line already correctly excluded an undecryptable secret from "ready".
- The installer no longer dies with only `install failed: fetch failed` when a network error hits after the deploy (IRIS-312). It now sets Node's connection attempt timeout to 2 seconds at start unless you already set one via `NODE_OPTIONS` or a node flag (the fix for `workers.dev` timeouts on WSL2 with Node 22), and a claim-step error names the step and the network cause (for example `ETIMEDOUT`), says the Worker is already deployed at its URL and may not be claimed yet, and tells you to open its `/setup` page with your saved `IRIS_API_TOKEN` to claim the bot (a re-run skips the claim, because the token already exists).
- The limited-model note (the agent telling the user it is running on Workers AI, a smaller option) now follows the provider actually in use after a `PUT /config/model` override, not the deploy-time one `liveModels(env)` snapshotted at construction (IRIS-334). Before, a Worker deployed on `workers-ai` that was switched to a real provider kept the note in every new conversation, and the reverse (deployed on a real provider, switched to `workers-ai`) never showed it at all.
- `service_fetch`/the `github` tool now sends a default `User-Agent` to GitHub (`Iris (+https://github.com/irisworks/iris-core)`), overriding any caller-supplied one the same as every other injected header (IRIS-332). Before, GitHub's API refused every call with no `User-Agent` (`403 Forbidden ... Please make sure your request has a User-Agent header`), so the first attempt always failed and the model had to add its own header to recover. Core's own broker (`iris-runtime/src/broker/services.ts`) gets the identical fix, since it has the exact same gap.
- The installer no longer skips the Telegram claim step on a re-run (IRIS-311): `IRIS_API_TOKEN` already exists and cannot be read back, so it now asks for it (optional) and runs the usual status check and claim with it, or, if skipped, prints the exact `POST /telegram/claim` and `GET /setup/status` `curl` commands with the Worker URL. The installer never logs the token, but it is shown while typed, like the other prompts. A pasted token the Worker rejects, or any failure of the check or claim with it, prints the reason and the same commands instead of failing the run, and a re-run with stdin closed skips the prompt instead of hanging.
- The `/setup` page now sends `Content-Security-Policy` (per-response nonce for its one inline script and style, `default-src 'none'`, `connect-src 'self'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `Cache-Control: no-store`, so another site can no longer embed the form that asks for the owner's token. Its script also stops writing server text with `innerHTML`: the claim link is a DOM element (shown only if it starts with `https://t.me/` or `https://telegram.me/`, otherwise the page says "Unexpected claim link") and error messages are set as text. A second submit no longer leaves a second status poll running (IRIS-319).
- `/health` and `/setup` now answer only `GET` and `HEAD`; any other method gets `405 method_not_allowed`, with or without a token, like every other route (IRIS-318). Before, `POST /health` and `DELETE /setup` answered `200`.
- The Workers AI lane now requests a generous output-token limit (16,384, matching the direct lane) instead of the catalog default, which for the default reasoning model (`@cf/openai/gpt-oss-120b`) could be as low as 8,192 tokens shared between hidden reasoning and visible text - cutting a long answer off after as little as 100-150 characters, with no indication anything was cut (IRIS-326). When a final answer still has real text but ends on the model's own output limit (`stopReason: "length"`), Telegram now appends "[cut short - reached the output limit]" and logs it the same way an empty answer already was (IRIS-316/IRIS-347); the HTTP API surface still only gets the empty-answer fallback, not this notice, since the stop reason isn't available at that point - a known, documented gap, not silently dropped.
- **Behavior change**: `PUT /secrets/:name` with no `agentReadable` flag now defaults to hiding the value from the owner's own `GET /secrets/:name` too, not just from the agent - the value is returned only when `agentReadable: true` is set explicitly. Before, a bare `PUT {"value": "..."}` was readable back by default, which the docs and the flag's own name did not suggest. `proxyOnly` is unaffected (it already forced this). The Worker's own internal Telegram webhook secret, which nothing but the Worker's own webhook check ever needs to read, is now stored `proxyOnly` explicitly rather than relying on the old default (IRIS-328).
- Telegram replies no longer show a backslash in front of `<`, `>`, `&`, `*`, `_` or `` ` `` when the model writes a Markdown backslash escape for one of those (IRIS-325) - fixed in `@irisworks/iris-runtime`'s shared `toTelegramHtml()`, which Lite reuses as-is.
- `PUT /config/model`'s `region` field now actually flows through for `amazon-bedrock`: it is stored and used the same way `provider`/`model`/`baseUrl` already are, wins over the deploy-time `IRIS_MODEL_REGION` secret, and is echoed back by the route. Before, it was silently accepted and discarded - the configured Region only ever came from `IRIS_MODEL_REGION`, which isn't settable through the API at all, so anyone using `PUT /config/model` as documented hit an opaque `model_error` with no clue the Region was wrong (a Bedrock bearer key is itself Region-scoped, so a mismatch looks like a bad key, not a bad Region) (IRIS-346).
- A model `baseUrl` and an MCP server `url` on `localhost`, a loopback, private or link-local address (including `169.254.169.254`) or an internal name (`*.internal`, `*.local`, a single-label name) are now refused with `400`, and MCP `headers` are only accepted with an `https://` url (IRIS-320). Before, both were accepted, and header tokens could be stored for a plain `http://` server.
- The installer now checks the Telegram bot token with `getMe` right after it is typed, on every run and before anything is stored or deployed (IRIS-317). Before, a typo on a re-run silently replaced the working token and the bot went quiet, and on a fresh install the token was only checked after the secrets were set and the Worker deployed.
- The Telegram bot no longer stays silent when the model's final message has no text: the chat gets "I could not finish that. Please try again." and the Worker log says why (stop reason and message parts, never the text) (IRIS-316). A run that fails outright is covered too, see IRIS-329 above.
- A message, history, stream, stop, reset, inject-turn or attachment call for a session id that was never created, or was deleted, now answers `404 session not found` (IRIS-321). Before, an unknown id ran a full turn in an unlisted conversation that `DELETE` could not remove, and a deleted id answered `500`.
- A shell command that needs the owner's confirmation now runs once the owner approves it. The `bash` tool used to re-check the command after the approval hook had passed it and refuse it again, so approved commands never ran. In a conversation with no way to ask for approval it is still refused.
- The `browser` skill capability now also needs the `LOADER` binding, matching when the browser tool is actually offered.

