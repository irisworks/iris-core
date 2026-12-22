# Changelog

## [Unreleased]

### Fixed

- The broker's `github` gateway service now sends a default `User-Agent`
  (`Iris (+https://github.com/irisworks/iris-core)`), the same way every
  other injected header overrides a caller-supplied one. GitHub's API
  refuses any request with no `User-Agent` (`403 Forbidden ...  Please make
  sure your request has a User-Agent header`), so the first `/proxy/github/...`
  call always failed until the caller added one itself. Iris Lite's own
  `service_fetch`/`github` tool (`iris-lite/src/tools/service-fetch.ts`)
  mirrors this same service map and gets the identical fix.
- Iris Lite: a run can no longer hang forever with no reply at all - not even
  the usual empty-answer fallback. Seen both right after denying a
  confirm-class command (replying `no` to a Telegram approval prompt) and on
  a plain message that was only queued behind an unrelated pending approval.
  Neither case had a timeout anywhere in the path to the model's own
  follow-up reply. A short watchdog (90s) now re-arms every time the model
  actually starts a request - never while a message is merely queued behind
  a pending approval, which can genuinely wait up to 24h; if a request is
  still going when it fires, the run is aborted and the user gets the same
  "I could not finish that. Please try again." notice. See
  `docs/iris-lite-sandbox.md`.
- Telegram: a Markdown backslash escape (`\<`, `\>`, `\&`, `\*`, `\_`, `` \` ``, `\\`) the model
  wrote to mean a plain character, not markup, reached the chat with the backslash still
  showing (e.g. `\< \> &` instead of `< > &`). `toTelegramHtml()` now parks an escaped character
  the same way a code span already is, so it can't be re-escaped or falsely picked up as real
  `**bold**`/`_italic_` markup by the passes below it, and restores the plain character at the
  end. A code span's own backslashes (a literal `\n` or `\d` in an example) are untouched.
- Iris Lite: `POST /sessions/:id/message` and a polled operation no longer
  show a bare empty string for a `"done"` operation whose run genuinely
  answered with no text at all (a tool call it never followed up, a cut-off
  reasoning turn). Telegram already substituted a clear notice for this case;
  the HTTP API now gets the same one. See `docs/iris-lite-troubleshooting.md`.
- Iris Lite: the Telegram bot no longer replies with a raw model token (such
  as `<|start|>assistant<|channel|>`) instead of an answer, on the Workers AI
  lane. gpt-oss's "Harmony" chat format uses special tokens to separate
  channels inside one completion, and the model wire passes the model's text
  straight through with no awareness of that format, so such a token can ride
  along unparsed. Both places Iris Lite assembles final text for a person
  (the HTTP API/history path and the Telegram path) now strip a leaked token
  before it reaches them. See `docs/iris-lite-models.md`.
- Iris Lite: a confirm-class shell command (such as `terraform destroy`) can
  no longer run in a conversation where approval isn't actually deliverable
  (a Telegram group, the HTTP API). `canAskApproval` was a boolean computed
  once when the extension was built, always true, so the `bash` tool's own
  backstop could never catch this - the only real gate was the async
  approval-request path, and something there let one such command run once
  in a group with no approval prompt and no refusal. Both the approval hook
  and the `bash` tool now re-check, fresh on every call, whether this exact
  conversation is the owner's private Telegram chat. See
  `docs/iris-lite-sandbox.md`.
- Iris Lite: MCP servers no longer fail with "not reachable" on a real
  deployment. The client now uses a JSON schema validator built for the
  Workers runtime instead of the SDK's default (which built validators with
  `new Function(...)`, rejected there). See `docs/iris-lite-mcp.md`.
- Iris Lite: the `bash` tool now reports a genuine sandbox infrastructure
  failure (the container not finishing its start before the first command, for
  example) as a normal tool result the agent can read and answer about,
  instead of an uncaught error. See `docs/iris-lite-sandbox.md`.
- Iris Lite: the operator constitution now tells the agent to report a tool's
  result exactly as it came back, and never invent a count, size or other
  figure the tool did not return. Found after a sandbox output-cap test where
  the agent fabricated precise-sounding byte and line counts that didn't match
  the actual truncation note. See `docs/iris-lite-sandbox.md`.
- Iris Lite: the operator constitution now tells the agent that a tool's
  earlier failure in a conversation is not its current result, and to call it
  again when asked rather than answer from memory. Found after a fixed
  `OPENAI-API-KEY` still got reported as "credit_balance_exhausted" from an
  earlier real failure, twice, with the tool never actually called again.
  Confirmed fixed live, with a real voice note transcribed correctly on the
  first retry after replacing the key. See `docs/iris-lite-secrets.md`.
- Iris Lite: `PUT /config/model` now accepts `costPerMillionInput` and
  `costPerMillionOutput` for the `azure-foundry`/`custom` direct model lane.
  No pricing table covers a self-hosted or BYOK endpoint, so Langfuse always
  showed $0.00 cost for it, even on a real paid deployment. Confirmed fixed
  live, with a real DeepSeek-via-Azure-Foundry turn now showing a correct,
  non-zero cost in Langfuse. See `docs/iris-lite-configuration.md`.
- Iris Lite: `send_email` and `transcribe_audio` are no longer offered as
  callable tools before their key (`RESEND-API-KEY`, `OPENAI-API-KEY`)
  actually exists. Previously both were always offered, so the agent could
  claim "I can send email" and only fail once it actually tried. Confirmed
  live: neither tool was offered with no keys set; only `send_email` appeared
  after setting `RESEND-API-KEY`, with `transcribe_audio` still correctly
  hidden. See `docs/iris-lite-secrets.md`.
- Iris Lite: the `bash` tool's truncation note (what's actually known when a
  command's output is cut) now reaches the agent at all. The harness's own
  generic output cap keeps a tool result's *beginning* by default and drops
  the rest - since the sandbox's own truncation note sat at the *end* of its
  result, any output over about 2000 lines lost that note before the agent
  ever saw it, leaving only raw command output with nothing saying the real
  total is unknown. This is most likely the root cause of IRIS-338, where the
  agent reported invented byte/line totals for a truncated command: two
  earlier, prompt-only fixes for that report didn't stop it, because the real
  tool-level diagnostic was never reaching the agent to begin with. The `bash`
  tool now keeps its result's end instead, and reports the real kept byte and
  line counts (not just the fixed cap) alongside an explicit "unknown beyond
  this point" note. Confirmed live: asked DeepSeek-via-Azure-Foundry to run
  `yes hello` (infinite output) and, even when pressed for "just an estimate,
  a guess is fine", it declined to give one and correctly reported the real
  captured counts. See `docs/iris-lite-sandbox.md`.
- Iris Lite: the bearer-token auth check now rejects a lowercase or mixed-case
  `bearer`/`BEARER` scheme, even with the correct token - a deliberate
  decision (IRIS-309) to be stricter than the Authorization header spec
  technically allows. Confirmed live: `bearer <token>` and `BEARER <token>`
  both now answer 401 where they previously passed.

## [1.14.0] - 2026-12-11

### Added

- `@irisworks/iris-runtime` can be published to npm (`publishConfig`: public, with
  provenance) by a new "Publish @irisworks/iris-runtime to npm" workflow. It only runs
  when an `npm-vX.Y.Z` tag is pushed or when started by hand (a manual run
  defaults to a dry run), never automatically. It checks the tag, that the
  version matches `package.json`, that the commit is on `main`, that CI's build is
  green on it, that the version is not already on npm, and the tests. See
  `docs/RELEASING.md`.
- CI loads every exposed `@irisworks/iris-runtime` subpath in workerd and calls a
  function from each (`iris-runtime/test/workerd`, with its own lockfile).
- `upgrade-iris` and the `bootstrap.sh` hint look only at `v*` tags, so the new
  `npm-` tags are never reported as the installed version.
- `set-secret request` walks an intake chain: a Slack "Enter secret" button
  that opens a private modal (needs Slack Interactivity enabled), then the web
  drop link — public via `IRIS_BASE_DOMAIN`, or through a temporary
  `cloudflared` quick tunnel when installed, else a local path.
- Langfuse: `IRIS_LANGFUSE_HOOK` names an optional module whose synchronous
  `attributes()` (named export, on the default export, or the default-exported
  function) adjusts the attributes stamped on every span (session id, user,
  environment, release, trace name, trace metadata) without patching core. A
  module that fails to load within 5s, throws, or returns a promise leaves the
  defaults and logs one warning. Library hosts call the exported
  `loadLangfuseHook()` (#312).
- Langfuse: each generation now carries the run's messages before it (user
  message, earlier replies and tool calls, tool results) as chat-format input,
  each message capped at 2,000 characters, and its reply with tool calls as
  output, capped at 19,000. Langfuse's session view shows the turn as a
  conversation. The system prompt, earlier turns and thinking are not sent;
  `LANGFUSE_CAPTURE_IO=false` drops all of it (#312). Default capture now
  includes tool results (each capped at 2,000 characters). A windowed input
  never separates a tool result from its call, and a reply's text and tool-call
  arguments share one budget so it stays a chat object.
- `upgrade-iris --migrate-secrets` moves a legacy env-mode install to the
  encrypted store; without it, `upgrade-iris` lists what would move.
  `iris-secret import-env --dry-run` lists without importing.

### Changed

- `@iris-core/runtime` now has an `exports` map: ten small pure helpers load
  without Node-only dependencies (`/redact`, `/transport-types`,
  `/channel-observers`, `/bash-classify`, `/telegram-format`,
  `/telegram-claim-core`, `/event-format`, `/api-helpers`, `/context-helpers`,
  `/session-model`) so another runtime, such as a Cloudflare Worker, can reuse
  them. The package root is unchanged. To make that possible, the bash command
  classifier, Telegram formatting and message types, the Telegram claim state
  machine, event parsing and the `[EVENT:...]` message format, API caller and
  identity helpers, `<dynamic_context>` stripping, and the session record and
  merge moved into their own files. The old files re-export them, so existing
  imports and behaviour are unchanged. Because `exports` closes the package to
  unlisted paths, deep imports such as `@iris-core/runtime/dist/...` no longer
  resolve; use the listed subpaths, the root, or `/package.json`. See
  `docs/runtime-subpaths.md`. Three regexes CodeQL flagged as slow on long
  input (the `rm -rf /` check and two code-fence patterns in Telegram
  chunking) are now linear-time code with identical results.
- The `set-secret` skill accepts a secret pasted in chat as a last resort, when
  no request route works or the user says chat is their only option. It stores
  the value from stdin, warns once, and never echoes it.

### Security

- Web UI `/upload` is streamed to disk and capped by `IRIS_WEBUI_MAX_UPLOAD_MB`
  (default 25); `serve-public` sets nginx `client_max_body_size` to match.
- Web UI login backs off per IP after 3 failures (429 + `Retry-After`) and logs
  each failed attempt.
- Web UI session cookie gets `Secure` over TLS; sessions now last up to 30
  days and are revoked when `IRIS_WEBUI_PASSWORD` changes.
- Bump `ws` to 8.23.2 (unbounded automatic pong responses could exhaust memory).
- Bump `cross-spawn` to 7.1.2 via an override (command injection on Windows when spawning batch files).

### Fixed

- Langfuse v4 (events-only mode): session, user, environment, release, trace
  name and tags are now stamped on every observation, not only the root span,
  so session cost/token totals and Session ID filters include the generations
  and tool calls. The turn's message and reply are also sent as the root
  observation's `input`/`output`, which v4 displays (#312).
- A sub-agent's terminal `error` on the bridge stream now surfaces immediately instead of first polling the job log for up to 60s.
- In legacy env mode, `set-secret` and the secrets API now say the install is
  in env mode and how to migrate, instead of a generic failure.
- Store mode: LLM provider keys now resolve from the store by the `models.json`
  `apiKey` name (e.g. `AZURE_FOUNDRY_KEY`), so providers whose id differs from
  their env var keep working after `iris-secret import-env` (#287).

### UPGRADING

- `@iris-core/runtime` now has an `exports` map. Deep imports such as
  `@iris-core/runtime/dist/...` no longer resolve; use the root, the listed
  subpaths, or `/package.json` (see `docs/runtime-subpaths.md`). Installs that
  only run the `iris` service are unaffected; this matters to hosts that import
  the package as a library.
- Legacy env-mode installs: run `upgrade-iris` to list the secrets that would
  move to the encrypted store, then `upgrade-iris --migrate-secrets` to move them.

## [1.13.1] - 2026-12-02

### Fixed

- Everything a `task` does is now recorded. Its tokens and cost are added to
  the run's totals, each of its model calls is a `task-llm-call` generation in
  the Langfuse trace and each of its tool calls (bash, read, edit, MCP, ...) is
  a `TOOL` observation, all nested under the `task` observation (a generation's
  `input` is only the context, system prompt size and tool names). Before, a
  task's spend and inner steps were missing from both. This includes tasks that
  fail or time out; scheduled `--as-task` runs are not recorded yet.

## [1.13.0] - 2026-12-02

### Added

- `POST /sessions/:id/message` accepts `userId`, `userName` and `role`. With a
  `userId`, Iris also loads `users/<userId>/MEMORY.md` and `PREFERENCES.md` for
  that turn and saves personal facts there. Under `--sandbox=bwrap` only that
  user's directory is mounted, writable, for the turn. A message from a
  different user is queued for its own turn, not folded into the running one.
- `task` tool takes optional `context: "lean"` (skills index only, no
  constitution) and a `tools` allow-list, so cheap tasks skip the full system
  prompt. `IRIS_TASK_CONTEXT=lean` makes lean the default; it stays `full`.

### Changed

- Default constitution: when one of Iris's own skill scripts fails mid-task,
  she now diagnoses, fixes, and re-runs it instead of stopping to ask. Installs
  with their own `CONSTITUTION.md` are unaffected.
- System prompt gains a "When Your Own Skill or Script Fails" section: diagnose,
  fix, and re-run (up to 3 attempts per script) before asking; check for partial
  side effects before retrying; never publish on a guessed value. Custom
  constitution/operator instructions take precedence.

### Fixed

- Switching a thread to a chat-completions model (e.g. Kimi-K2.6) after another
  model wrote its history no longer yields empty replies: foreign tool-call ids
  are rewritten to `functions.<tool>:<n>` in memory on load. A run that ends with
  no text and no tool call is retried once, then posts a visible error.
- `attach` no longer uploads to another channel when two channels' runs overlap.
- `github`, `spawn-agent`, and `self-extend` skills push with an
  `x-access-token:` URL, fixing `could not read Username` on token-only pushes.
- `github`, `spawn-agent` and `self-extend` skills fetch the PAT with `get-secret GITHUB-TOKEN`
  instead of `$GITHUB_TOKEN`, so pushes work in store/proxy secrets mode.
- The system prompt tells the agent to resolve credentials with `get-secret`
  rather than concluding they are missing from the environment; the rule is
  documented for skill authors in `docs/skills.md`.

### Security

- Bumped transitive `hono` 4.13.7 -> 4.13.13 (GHSA: `serveStatic` double path decoding).
- Removed unused dependency `@anthropic-ai/sandbox-runtime` (and its
  `shell-quote` override); it was the last consumer pinning `zod` to 3.x.
- Bumped transitive `undici` 8.10.2 -> 8.12.3, `zod` 3.25.76 -> 4.6.7,
  `body-parser` 2.3.0 -> 2.4.0, `fast-uri` 3.1.8 -> 3.1.9 and `ip-address`
  10.7.3 -> 10.7.4 (DoS, SRI bypass and URI-parsing GHSAs). `undici` is pinned
  via `overrides` since `pi-coding-agent` locks 8.10.2 exactly.

## [1.12.1] - 2026-10-14

### Fixed

- The first request of a new session (sub-agent bridge requests, first turn after
  a reset) is no longer sent without tools.

## [1.12.0] - 2026-10-07

### UPGRADING

- Messages sent while a turn is running are now folded into that turn instead
  of queueing as a separate run. Set `IRIS_STEER_MESSAGES=false` to keep the
  old queueing behavior.
- Mistral installs: `devstral-medium-latest` is decommissioned and upgrading
  does not rewrite an existing `/iris/.env` or `models.json`. If `IRIS_MODEL`
  still names it, switch to `codestral-2508` and add that model to
  `models.json` (see `data/models.json.template`), then restart `iris`.
- `task` and `--sandbox=bwrap` are opt-in; nothing changes unless
  `IRIS_TASKS_ENABLED` / `--sandbox=bwrap` are set. `bwrap` refuses to start
  without `IRIS_API_TOKEN` (and a web UI password when the web UI is on).

### Security

- Bumped transitive `fast-uri` 3.1.7 -> 3.1.8 (GHSA-hrr3-gc8f-f4qj) and
  `ip-address` 10.5.0 -> 10.7.3.
- Pinned transitive `shell-quote` to 1.12.0, fixing a critical command
  injection vulnerability in `quote()` (GHSA-pqg4-j6r4-53mv).
- Pinned transitive `proxy-addr` to 2.0.8, which fixes IPv4-mapped IPv6
  addresses bypassing trusted proxy subnets (CVE-2026-90711).

### Added

- A `task` (tool call or `--as-task` event) now posts a one-line record of
  each state-changing tool call it made (`bash`/`edit`/`write`/MCP; reads are
  omitted) into the channel, on success as well as failure. Closes #261.
- Messages sent while a turn is running (Slack DMs/mentions/session threads,
  Telegram, web UI) are folded into that turn after the in-flight tool call,
  all waiting messages together, instead of queueing as separate runs.
  `IRIS_STEER_MESSAGES=false` restores queueing. Closes #272.
- `task` tool, gated on `IRIS_TASKS_ENABLED`: runs an isolated, fresh-context
  sub-agent to completion (same model/executor/tools as the caller, minus
  `task` itself) and returns only its final text — every intermediate tool
  call and reasoning turn stays out of the calling channel's context.
  `IRIS_TASK_MAX_MS` (default 5m) bounds one run, `IRIS_TASK_MAX_CONCURRENT`
  (default 3) caps how many run at once process-wide. `schedule every`/`schedule
  once --as-task` fires a scheduled event through this machinery instead of a
  full channel turn, so a recurring job no longer grows the channel's session
  history on every firing; without the flag it falls back to today's
  full-turn behavior. Destructive bash commands that need confirmation are
  refused inside a task. Closes #253.
- `--sandbox=bwrap`: runs each channel's commands in a bubblewrap sandbox —
  only the channel dir is writable, other channels and the runtime env are
  hidden, network is shared. Requires `IRIS_API_TOKEN` to protect the
  loopback API from sandboxed commands; an enabled web UI requires its password
  too. Fixes #267.

### Changed

- Mistral default model is now `codestral-2508` (Codestral 25.08, 256k
  context), replacing the decommissioned `devstral-medium-latest` in
  `bootstrap.sh` and `data/models.json.template`.
- Upgraded `@earendil-works/pi-agent-core`, `pi-ai` and `pi-coding-agent` from
  0.84.2 to 1.0.0 (Node >=22.19). The per-run system prompt is now supplied
  through the resource loader instead of the read-only
  `agent.state.systemPrompt`. Also pulls in `undici` 8.10.2, which clears the
  open undici security advisories. Closes #270.

## [1.11.1] - 2026-09-09

### Fixed

- `bootstrap.sh`: `IRIS_DIR` is now overridable (was hardcoded to `/iris`),
  enabling a second install on one host. Secret/token prompts (LLM provider
  keys, Slack/Telegram/GitHub, Resend/Perplexity, AWS Bedrock) now use an
  already-exported env var directly instead of ignoring it and blocking on
  interactive input. Fixes #262.

## [1.11.0] - 2026-09-03

### Added

- `read_full(id)` tool: when a tool output is truncated (bash, or a `read`
  hitting the JSON structural-summary path), the full content is saved under
  the channel dir and the truncation notice includes an id to retrieve it
  with, instead of discarding it outright. `IRIS_FULL_OUTPUT_RETENTION_MS`
  (default 24h) controls how long saved output is kept. Fixes #159.
- `agents/lib/register-bridge.sh collect-secrets <skill-dir>...` and
  `check-secrets <secrets_csv>`: deterministically union a skill's declared
  `secrets:` frontmatter across every skill attached to a new sub-agent, and
  proactively warn (without blocking spawn) about any that don't resolve yet.
  `spawn-agent` now calls these — in both the default service-mode flow and
  the `--mode=docker` Terraform flow, which also appends the agent's own LLM
  key when the module's `secrets_mode` is `store`/`proxy` — instead of
  reading `SKILL.md` frontmatter by hand. Closes #125.
- `scripts/cut-release.sh`: signs and pushes the release tag and publishes
  the GitHub Release from `iris-runtime/package.json` + the CHANGELOG entry,
  replacing the manual multi-command sequence in `docs/RELEASING.md`.

### Changed

- Bumped `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, and
  `@earendil-works/pi-coding-agent` from 0.79.0 to 0.84.2 (they version in
  lockstep) and migrated the engine wiring to the new API (#215):
  - Model and auth resolution moved from the removed
    `AuthStorage`/`ModelRegistry.create()` pair to a single `ModelRuntime`
    per workspace, created once at engine startup (auth at
    `~/.pi/iris/auth.json`, custom providers from `<workspace>/models.json`
    as before). A broken models.json or auth file now fails fast at startup
    instead of on the first message.
  - The agent's stream function is now wired through `ModelRuntime.streamSimple`
    with upstream's settings-driven retry/timeout plumbing: provider-level
    retries absorb transient blips (429s, mid-stream connection resets) inside
    a single LLM call instead of failing the whole turn, and hung streams fail
    fast on an idle timeout rather than waiting out Iris's blunt whole-call
    timer — including the `httpIdleTimeoutMs: 0` ("disabled") setting, which
    is now substituted with max int32 like upstream's own reference streamFn
    does, instead of causing every stream call to fail immediately. The
    whole-turn retry loop (`IRIS_LLM_MAX_RETRIES` etc.) remains as the
    backstop; if its `IRIS_LLM_TIMEOUT_SECS` fires while a provider-level
    retry is backing off, raise it — no code change needed.
  - `normalizeModelsJsonApiKeys` (the models.json bare-apiKey-to-`$NAME`
    rewrite) and `applySecretStoreApiKeyFallback` (the secret-store/broker
    fallback wrapping every auth-resolution call, including pi-coding-agent's
    internal compaction/branch-summary paths) now target `ModelRuntime`
    instead of the removed `ModelRegistry`. 0.84's config resolver treats a
    bare (un-prefixed) `apiKey` value as a literal string rather than an env
    reference — without the fallback, a custom provider's key would silently
    resolve to that literal field value in store/proxy secrets mode instead
    of a real key or a clear error.
  - Model resolution is registry-only now: an unknown `provider/model`
    combination errors with a pointer to `models.json` instead of falling
    back to pi-ai's deprecated built-in catalog lookup.

### Security

- Bumped `fast-uri` (transitive, via `ajv`) 3.1.5 -> 3.1.7, resolving
  host-confusion/SSRF advisories fixed upstream in 3.1.6.

## [1.10.1] - 2026-09-01

### Fixed

- `ModelRegistry.hasConfiguredAuth()` had the same `process.env`-only bypass
  as #242's `getApiKeyAndHeaders()`, and ran earlier in the message-send
  pre-flight check — so every turn (not just compaction/branch-summary)
  failed once a `models.json` provider's `apiKey` env var was scrubbed by
  `IRIS_SECRETS_MODE=store`. `applySecretStoreApiKeyFallback` now wraps
  `hasConfiguredAuth` too, checking the secret store (store mode) and
  `process.env` synchronously since its callers never `await` it. Fixes #248.

## [1.10.0] - 2026-08-31

### Added

- `IRIS_SESSION_TIMEOUT_MS` env var to configure how long `POST
  /sessions/:id/message` waits for a reply before returning a 504, across all
  transports (Bridge/Web/Slack/Telegram; defaults unchanged per transport).
- `scripts/hooks/pre-commit`: opt-in git hook that runs `gitleaks` on staged
  changes before each commit, mirroring the CI secret scan locally. Enable
  with `git config core.hooksPath scripts/hooks`.
- `IRIS_WEBUI_HOST` env var lets `WebTransport` bind beyond loopback, matching
  the `IRIS_API_HOST` pattern (including a warning if widened without
  `IRIS_WEBUI_PASSWORD` set). Fixes #239.

### Changed

- `bash`, `read`, and MCP tool output now share a single `truncateForToolOutput`
  helper (`engine/tools/truncate.ts`) for the JSON-structural-summary-vs-head/tail
  truncation decision, instead of each call site duplicating the same
  `compressJsonStructure(x) ?? truncateHead/Tail(x)` logic. Fixes #221.

### Fixed

- Custom-provider `apiKey` values in `models.json` configured as a bare env
  var name (e.g. `"MY_KEY"` instead of `"$MY_KEY"`) were echoed back
  literally by `ModelRegistry.getApiKeyAndHeaders()` instead of resolving
  from the environment. Normal turns fell back to the real key via a guard,
  but compaction and branch-summary called the registry directly and sent
  the literal string, causing a 401 and silently breaking compaction. The
  fix now also creates the channel directory before writing the normalized
  `models.json`, since a fresh channel's first `/compact`/`/reset` can reach
  it before the directory otherwise exists, and only rewrites an all-caps
  `apiKey` when a matching env var is actually set, so a literal key that
  merely looks like an env-var name is never turned into an unresolvable
  reference. Fixes #232.
- Channel-observer `thinking` events now carry the reasoning text alongside
  the existing typing signal, so `GET /sessions/:id/stream` clients and other
  `ChannelObserver`s can render the model's thinking instead of a bare
  indicator. Fixes #235.
- `test/bridge-fallback.test.mjs`: replaced a fixed 50ms sleep with a poll on
  `hasPendingBridgeRequest()` before asserting a request is pending, fixing
  load-flakiness under the full test suite. Fixes #224.
- `models.json`-loaded providers (e.g. Foundry) with a `$`-prefixed `apiKey`
  env var reference failed once `IRIS_SECRETS_MODE=store` scrubbed that var
  from `process.env` — `pi-coding-agent`'s `AgentSession` resolves auth for
  compaction and branch-summary by calling `ModelRegistry.getApiKeyAndHeaders()`
  directly, bypassing the secret-store fallback in our `getApiKey()` callback.
  The fallback now wraps `ModelRegistry.getApiKeyAndHeaders()` itself, so every
  caller gets it. Fixes #242.
- `GET /bridge/jobs/:requestId` no longer leaks the raw error message (and
  implicit file path/stack info) when the durable job log fails to read;
  the detail is logged server-side and a generic message is returned
  instead.

## [1.9.0] - 2026-08-25

### Added

- `GET /sessions/:id/stream`: SSE endpoint on the session API that mirrors a
  session's live `thinking`/`status`/`tool`/`final`/`file` events, so an
  out-of-process caller can watch an API-driven turn without the
  `WebTransport` WebSocket (#227).
- `SENSITIVE_ENV_VARS` is now extensible via `meta/secrets-config.json`
  (`extraSensitiveEnvVars` array), merged into the built-in list for both
  `scrubProcessEnv()` and `iris-secret import-env`. Fixes #228.

## [1.8.1] - 2026-08-24

### Added

- Bridge replies now survive a dropped connection or a sub-agent restart
  mid-request (durable job handle). Alongside the live NDJSON stream, every
  `status`/`final`/`error` event is appended to
  `{workingDir}/bridge-jobs/{requestId}.jsonl` with a monotonic `seq`, and the
  bridge server serves that log back via `GET /bridge/jobs/{requestId}?since={seq}`
  (events after `seq` plus a `done` flag). When a stream breaks mid-run,
  `callAgentBridge()` resumes from its last seen `seq` and polls the job log
  until the reply shows up instead of failing — stream-when-connected,
  poll-to-recover, both reading the same log. A caller disconnect is not
  recorded as a failure: the run keeps going and the reply stays recoverable.
  Finished logs are swept after `IRIS_BRIDGE_JOB_RETENTION_MS` (default 24h);
  recovery re-polls every `IRIS_BRIDGE_JOB_POLL_MS` (default 2s) and gives up
  on the overall bridge deadline or `IRIS_BRIDGE_IDLE_TIMEOUT_MS` of silence.
  What remains unrecoverable by design: if Iris herself restarts mid-request
  nobody re-issues the poll automatically — the reply stays in the sub-agent's
  job log for manual fetch until the sweep. See `docs/sub-agents.md`. (#137)

- Bash tool policy layer with a tamper-resistant command audit log (#131).
  Every bash command is now screened before execution: reads of secret files
  (`.env`, `secret.key`, `secrets.json.enc`, `agents.json`) and requests to
  cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`,
  `100.100.100.100`) are refused outright, and destructive commands (`rm -rf /`
  and near-root variants, `mkfs*`, `dd of=/dev/*`, `terraform destroy`,
  force-pushes to `main`/`master`/`release/*` including the `+refspec` force
  syntax, writes to `/etc/passwd`/`sudoers*`/`authorized_keys`/`sshd_config`,
  `systemctl disable|mask iris.service`) are held until the user explicitly
  confirms them in chat — the model asks, ends its turn, and may re-run the
  exact same command once after an affirmative human reply in the channel log.
  Every command appends a JSONL entry (channel, decision, exit code) to
  `<workspace>/meta/bash-audit.log` (override with `IRIS_BASH_AUDIT_FILE`);
  the writer only ever appends, never truncates, and `docs/bash-policy.md`
  documents the root-owned `chattr +a` setup that makes entries survive
  agent-side erasure attempts. `IRIS_BASH_POLICY=off` disables refusals and
  confirmation gates as an explicit escape hatch (auditing stays on). The
  layer is accident-catching, not a security boundary — pattern matching is
  trivially bypassed by an adversarial model, and docs say exactly that.

- Structural (schema-aware) compression for large JSON tool output: `bash`,
  `read`, and MCP tool results now emit a compact summary (keys/shape plus a
  handful of sample values) instead of a blind head/tail byte cut when the
  output is valid JSON over the size limit. (#158)
- Read handlers: workspace-discovered `read-handlers/<name>/handler.json`
  shell recipes that map a sniffed MIME type to a text-extraction command,
  hot-reloading the same way skills do. Core ships one, `pdf-text`
  (`pdftotext -layout`, `poppler-utils` now installed by `bootstrap.sh`), so
  the `read` tool extracts a PDF's text layer instead of dumping raw binary
  at the model — scanned/image-only PDFs have no text layer and read back
  empty. Overlays add or override handlers by directory name, same rule as
  skills. See `docs/read-handlers.md`. (#141)

### Security

- `bootstrap.sh` now defaults `IRIS_SECRETS_MODE=store` (#130): fresh installs
  get the AES-256-GCM encrypted secret store (keygen + `iris-secret import-env
  /iris/.env --prune`, both idempotent, no new daemon) instead of plaintext
  credentials in `/iris/.env`, closing the cheapest leak path — one `env` or
  `cat /iris/.env` tool call used to expose every key to the LLM context,
  transcripts, and channel logs. Resolution order: explicit `--secrets-mode`
  flag or `IRIS_SECRETS_MODE` env var → whatever the existing install's
  `/iris/.env` records (a plain re-run never silently migrates an env-mode
  install; pass `--secrets-mode=store` once to opt in) → `store` for fresh
  installs. Pre-broker installs whose `/iris/.env` records no mode but still
  holds credentials are detected and kept in `env` mode (with a log line)
  rather than silently migrated; only genuinely fresh installs get `store`.
  Existing env-mode installs are unaffected until they re-run
  bootstrap with the flag. A failed `import-env` is no longer silent: it dies
  with a message pointing at the env fallback that keeps credentials resolving.
  Docs: `docs/secrets.md` (store-first intro + mode table), `SECURITY.md`,
  `README.md`, `docs/configuration.md`, `docs/sub-agents.md`,
  `skills/search-web/search.sh`.
- Migrated `pi-agent-core`, `pi-ai`, and `pi-coding-agent` from the deprecated
  `@mariozechner` npm scope to `@earendil-works` at 0.79.0, fixing three
  high/moderate advisories with no fix released under the old scope
  (GHSA-jfgx-wxx8-mp94, GHSA-7v5m-pr3q-6453, GHSA-r95r-rj6r-c39x;
  Dependabot alerts #34, #35, #36). This dependency now requires Node
  >=22.19.0 (bundled `undici` uses newer webidl APIs); bumped
  `engines.node` and CI's `setup-node` version accordingly, and fixed
  `bootstrap.sh`'s Node-install gate, which previously skipped the Node 22
  install on any host already running Node 20 or 21.
- Bumped transitive dependency `shell-quote` (via `@anthropic-ai/sandbox-runtime`)
  to 1.10.0, fixing a critical command-injection advisory in `quote()`
  (GHSA-w7jw-789q-3m8p, Dependabot alert #29).
- Bumped transitive `axios` (1.15.0 → 1.19.0) and `form-data` (4.0.5 → 4.0.6)
  via `overrides` to pick up fixes for several high-severity advisories
  (prototype pollution / NO_PROXY bypass in axios, CRLF injection in
  form-data). `extract-zip` (pulled in by `@mariozechner/pi-coding-agent`)
  has no upstream fix yet — tracked, not resolved.
- Bumped `ws` (8.20.0 → 8.21.3) and transitive `hono`, `fast-uri`, `ip-address`
  to their latest patch releases. Split out of the `pi-coding-agent` 0.84.2
  group bump, which requires `agent.ts` changes for that release's breaking
  API changes and is tracked separately.

### Fixed

- `SESSION-` channel turns are now written to the session's `log.jsonl` on
  every transport. Slack and Telegram already logged them, but turns driven
  through `POST /sessions/:id/message` on a headless install (Bridge/Web
  transports) left no trace: `GET /sessions/:id/history` came back empty and
  restart replay had nothing to restore context from. The user message is now
  logged by `injectSessionMessage` and the run's final reply as a bot entry,
  matching the existing Slack/Telegram entry shape. (#217)

- Langfuse tool observations now reach the dashboard. The legacy REST batch
  endpoint (`/api/public/ingestion`) silently rejected `TOOL`-typed events
  with HTTP 207 while reporting success; the client has been migrated to the
  OTel ingestion path (`POST /api/public/otel/v1/traces`) that the official
  Langfuse SDK uses, which accepts the full observation type set. Generation
  observations are migrated to the same transport. (#IRIS-171)

## [1.7.0] - 2026-08-19

### Added

- Slack slash commands `/stop`, `/compact`, `/clear`, `/reset`, `/verbose` —
  handled from the `slash_commands` socket envelope, in `dm`/`admin`/`leads`
  channels. Registering them in the Slack app is optional; installs that don't
  keep using the bare-word spellings. Refused in `thread`/`interactive-thread`
  channels (a slash command carries no thread, so no session can be resolved)
  and in `passthrough` channels. (#156)

- `stop`/`compact`/`reset` sent inside a session thread now act on that
  session's run (`SESSION-<id>`) instead of the channel's, which has none. The
  session's Slack reply route is registered on the spot, so the status message
  lands in the thread even after a restart. (#156)

- `POST /sessions/:id/stop` — aborts a session's in-flight turn via the same
  `engine.handleStop` Telegram's `/stop`, Slack's `stop`, and the web UI's Stop
  button use. A turn driven through `POST /sessions/:id/message` previously
  could not be stopped by any means: `api.ts` had no stop route, and a
  `SESSION-` WebSocket refuses command frames. (#185)

- `attachments: [{local}]` on `POST /sessions/:id/message`, threaded through
  `injectSessionMessage` into the dispatched event. Each `local` must resolve
  inside that session's own directory. (#185)

- `POST /sessions/:id/attachments` — raw body + `X-Filename`, writes into the
  session's `attachments/` dir and returns the `local` handle. Mirrors
  WebTransport's `/upload` on the API's own port and token, so a programmatic
  consumer needs neither the web UI enabled nor its password. (#185)

- `safeJoin` moved from `transports/web/web.ts` to `engine/store.ts`, shared by
  both HTTP surfaces that write into a channel dir.

- The per-channel `ChannelQueue` moved from three identical copies (slack.ts,
  telegram.ts, bridge-transport.ts) to one shared `engine/channel-queue.ts`,
  with the 5-message overflow convention expressed once as
  `CHANNEL_QUEUE_LIMIT`/`isFull()`. No behavior change. (#138)

### Fixed

- Telegram: replying to an earlier message now prepends that message's content
  (or a content-type note for media) to the text Iris receives, so reply-based
  follow-ups resolve their context instead of arriving as standalone text. (#157)

- A leading `/` is now optional on the text-parsed control commands, so
  `@iris /stop` runs the command instead of becoming a prompt. (#156)

- **Behavior change:** `stop`/`compact`/`reset` in a DM or an explicit `@iris`
  mention now work in every channel mode, not only `admin`. Previously they were
  swallowed in other modes — neither executed nor answered. The `adminCommands`
  flag now governs only bare top-level channel text, which stays off for `leads`
  (an email bot's "STOP" is an unsubscribe keyword, not a command) and is on for
  `dm`, making `admin` mode identical to `dm` and a permanent alias. (#156)

- `BridgeTransport` now queues per-channel like Slack/Telegram, so two
  requests sharing a `conversationKey` (same `requestId` ⇒ same
  `BRIDGE-{id}`/`SESSION-{id}` channel) run one at a time instead of two
  concurrent runs interleaving writes to one `context.jsonl`. (#138)

- `injectSessionMessage` honors the same 5-message-per-channel queue cap as
  `enqueueEvent`, checked before the response promise is registered: a full
  queue rejects immediately (the API handler returns 504) instead of hanging
  until the 90s session timeout. (#138)

### Docs

- `docs/channel-modes.md` gains a Control commands section: what `stop` /
  `compact` / `reset` do and which message shapes are read as commands, plus the
  `admin`-is-now-`dm` note. Slash-command registration added to the Slack app
  reference in `docs/SETUP.md` and `bootstrap.sh`. (#156)

- `docs/web-ui.md` states what the web transport is not: the bundled page is a
  reference implementation, its password is a door lock rather than RBAC, and
  application developers should build against the session API instead. Adds the
  `ChannelObserver` seam for in-process consumers watching a run.

## [1.6.0] - 2026-08-19

### Added

- `upgrade-iris` skill — runs `scripts/upgrade.sh` from inside Iris. Blocks on
  uncommitted or unpushed work in the checkout the upgrade would move HEAD off
  (`--force` overrides, `--check` reports only), and runs detached in an
  `iris-upgrade` systemd unit so the `iris.service` restart can't kill the
  upgrade mid-flight. Output goes to `/iris/upgrade.log`.

- `engine/channel-observers.ts` — a mirror that forwards a run's
  thinking/status/tool/final/file events to a passive watcher of the same
  channel. This is what lets a `SESSION-` WebSocket see a turn that runs on
  Slack's, Telegram's, or Bridge's context. Off the hot path entirely when
  nobody is watching. (#180)

### Changed

- `agent.ts`'s attachment sniffing now uses `file-type`'s own `fromFile()`
  instead of a hand-rolled fd open/read/close, and sniffs all of a message's
  attachments concurrently instead of one at a time. The `read` tool's image
  sniff and full-image read now share one exec+base64-decode helper.

### Fixed

- `WebTransport` rejected the `SESSION-<id>` channels the runtime's own
  `injectSessionMessage` mints, so sessions driven through the session API
  could never open `/ws?thread=SESSION-<id>`, upload, or serve files. Both
  namespaces are now served; the auth gate and the rejection of every other
  channel namespace are unchanged. A `SESSION-` socket is read-only — the
  session API owns the turn. (#180)

- Image attachments and `read`-tool image reads were sent to the model at
  their original size, with no check against provider payload limits. Base64
  inflates the encoded size by roughly a third, so an ordinary unresized
  phone photo (often 3-5MB) can exceed a provider's per-image limit
  (Anthropic's is ~5MB) outright and fail the whole turn on nothing more
  than "the user sent a normal photo". Both paths now downscale through a
  new `engine/image-resize.ts` (Photon, `@silvia-odwyer/photon-node` — the
  same library `pi-coding-agent`'s own read tool uses upstream for this, not
  exposed through its public API, so reimplemented directly) if the image
  exceeds 2000px on its longest edge or 4.5MB encoded; images already within
  both limits (the common case) are returned unchanged. A decode failure or
  an image that can't be shrunk under the ceiling falls back to sending the
  original as-is rather than dropping the attachment or failing the read.
  The decode/resize/encode work now runs on a worker thread
  (`resizeImageIfNeededAsync`) instead of inline, so a large image no longer
  blocks the event loop for other channels while it resizes; the `read`
  tool's call also honors its `AbortSignal`. An animated GIF/WebP over the
  limit is left unresized rather than resized (Photon has no multi-frame
  API, so resizing would silently flatten it to a single frame).

- Telegram bridge/agent replies containing `<`, `>`, or `&` (e.g. file content
  like `<server-ip>`) could fail to display or break `editMessageText`, since
  `toTelegramHtml()` sent them unescaped under `parse_mode: "HTML"`. It now
  escapes the whole message before applying markdown-to-HTML formatting.

- Telegram code blocks no longer pick up stray markup: the emphasis and link
  passes ran over already-converted code, nesting a second `<code>` (rejected
  by Telegram) and turning `char *_x_` into `char *<i>x</i>`. Code spans are
  now parked behind placeholders until formatting is done.

- Telegram messages over 4096 characters are now split on the source text
  rather than the rendered HTML, so a cut can no longer land inside an entity
  or between `<b>` and `</b>` and cost the whole chunk. Chunk length is
  measured after escaping, and an oversized code block is re-fenced per chunk.

- Image attachments were recognized (or missed) by filename extension, not
  content — `agent.ts`'s inbound-attachment path and the `read` tool both
  looked at `.jpg`/`.png`/etc. before deciding whether to treat a file as an
  image. A Telegram document with no filename downloads as a bare `file`
  with no extension and was never recognized, regardless of what it
  actually was; any transport could in principle hand over a mislabeled
  attachment the same way. Both now sniff the file's actual magic bytes via
  a new shared `engine/mime.ts` (`file-type` under the hood, matching the
  approach `pi-coding-agent`'s own read tool uses upstream — not currently
  exposed through its public API, so reimplemented directly rather than
  deep-imported). `agent.ts` reads only the small header window sniffing
  needs before deciding, not the whole file; the `read` tool does the same
  through the executor (`head -c 4100 <path> | base64`, decoded and
  sniffed) since the path may be inside a sandboxed container/VM, not the
  host filesystem.

- Slack attachments raced their own message dispatch: `processAttachments()`
  queued a file download in the background and returned immediately, so a
  live message could reach `agent.ts`'s prompt-building before the download
  finished — `existsSync()` would come back `false` for a file that was
  simply still in flight, and it silently fell into the same bucket as a
  genuinely non-existent path. `processAttachments()` now also returns a
  `ready` promise that settles once every attachment in that call has been
  downloaded or failed; the message handlers bound-wait on it (default 10s,
  `IRIS_ATTACHMENT_DOWNLOAD_TIMEOUT_MS`) before the message is dispatched for
  processing, but ack Slack *before* that wait so the bound-wait doesn't widen
  Slack's redelivery window. Telegram already awaited its own downloads
  synchronously per message and didn't have this race. `agent.ts` now also
  checks `existsSync()` for every attachment *before* branching on mime type,
  and anything still missing (download still running past the bound, or
  failed outright — `ChannelStore.didDownloadFail()`) goes into a
  `<unavailable_attachments>` note instead of being silently handed over
  as an apparently-normal path.

- Slack event redelivery (e.g. a late ack, a socket reconnect) could double-log
  and double-dispatch a message — `SlackBot`'s own `logToFile()` had no dedup
  guard. Both message handlers now drop a redelivered `channel:ts` before
  logging or dispatching it.

- Attachments on messages logged while Iris was offline or mid-run vanished
  on replay. `log.jsonl` already records each message's `attachments` (`ChannelStore.logMessage()`
  writes the full `LoggedMessage`), but `syncLogToSessionManager()`'s
  `LogMessage` parsing type never read that field back out, so a photo or
  file sent during an outage or a long-running turn reappeared in context
  with no trace it had ever been attached. It now rebuilds the same
  `<transport_attachments>` block the live path uses (existence-checked, so
  a since-failed download is flagged `(not available)` rather than
  asserted). Fixed alongside: the session-dedup normalization that strips a
  message's attachments section before comparing against already-synced
  history was hardcoded to `<slack_attachments>`, so a Telegram or web
  message with attachments could dedupe incorrectly against its own live
  copy; it now uses the transport's actual tag name.

## [1.5.0] - 2026-08-13

### Changed

- `github` skill now teaches plain `git`/`git push` with the token in the
  push URL, instead of wrapping commits in a `github-commit` script — GitHub's
  own permission model already blocks pushes to repos Iris doesn't own, so
  the skill only needs to document the commands and the one org/repo check
  that matters (never push to `irisworks/iris-core`, the public upstream).
  `iris-git` (the git-identity wrapper) is also removed; `bootstrap.sh` now
  sets `user.name`/`user.email` once via local (not global) git config in
  `/iris/repo`, so plain `git commit` picks it up automatically.

### Added

- `gpt-5.6-luna`, `gpt-5.4-mini`, and `gpt-5.6-terra` model entries in
  `data/models.json.template`'s `azure-foundry` block, and in bootstrap's
  generated `openai` provider block. `gpt-5.6-luna` is now the bootstrap
  default model for the `openai` provider (`azure-foundry`'s default stays
  `Kimi-K2.6`).

### Removed

- `gpt-4o` / `gpt-4o-mini` entries from `data/models.json.template`'s
  `azure-foundry` block and bootstrap's generated `openai` provider block —
  retired-generation models.

### Fixed

- Switch bootstrap's generated `openai` provider block from `openai-completions`
  to `openai-responses`. Tool calls to `gpt-5.6-luna` and its siblings failed
  with `400 Function tools with reasoning_effort are not supported ... use
  /v1/responses or set reasoning_effort to 'none'` on `/v1/chat/completions` —
  the API defaults `reasoning_effort` server-side whenever tools are present,
  so omitting the param (`supportsReasoningEffort: false`) wasn't enough;
  `/v1/responses` doesn't have this restriction.

## [1.4.0] - 2026-08-12

### Added

- `scripts/upgrade.sh` — upgrades an install to the latest (or a given)
  release tag without re-prompting for secrets or manual steps. Auto-detects
  the pinned-clone shape (bumps `$IRIS_DIR/repo`, detects Key Vault vs
  `/iris/.env`, calls `bootstrap.sh` without `--setup`) vs. the overlay +
  submodule shape (bumps the `core/` submodule, rebuilds, restarts `iris`).

### Changed

- `MEMORY.md` contents and live MCP server status no longer live in the
  system prompt — both change turn to turn (memory whenever Iris writes to
  it, MCP status when a server flaps), and the system prompt sits at
  position 0 of the prefix Anthropic/Bedrock cache, so touching it
  invalidated the entire cached prefix (tools + system + full message
  history) on every turn regardless of how stable everything else was.
  They're now prepended to each turn's user message instead
  (`buildDynamicContext()` in `agent.ts`), after the cached history, where
  their churn is free. `buildSystemPrompt()`'s `memory`/`mcpStatus`
  parameters are removed accordingly.
- `install.sh` suppresses git's detached-HEAD advice when cloning/checking
  out a release tag, since that's expected and not an error.
- The per-channel `Agent` is now constructed with `sessionId: channelId`.
  `pi-ai` forwards `sessionId` to providers that key caching/routing off it —
  `openai-responses`'s `prompt_cache_key` and Mistral's native `x-affinity`
  header — neither of which Iris was previously setting, since nothing ever
  populated `sessionId`. Anthropic and Bedrock are unaffected: they cache off
  `cache_control` breakpoints, not a session id.
- Slack's and Telegram's channel/user directory sections in the system prompt
  are now sorted by ID (ordinal, not locale-aware) before rendering, so the
  directory renders byte-identical turn to turn and doesn't invalidate the
  prompt cache just because a new user/channel was discovered.
- `IRIS_COMPACT_THRESHOLD`'s default rises from `0.6` to `0.7` (see
  `docs/configuration.md`), now that pre-run auto-compaction is in place to
  keep it from being needed sooner. Note this doesn't change how the pre-run
  check handles an oversized image attachment in the *current* turn: that
  check is a char-count estimate over the system prompt and existing message
  history, computed before the new turn's message/images are appended, so a
  single large attachment isn't visible to it at any threshold — only the
  hardcoded ≥70% post-run check (real token counts from the provider) catches
  that case.

### Security

- The `github` skill and bootstrap's org/repo prompt now refuse to push Iris's
  commits to `irisworks/iris-core` itself or to any confirmed-public repo —
  previously, a missing `GITHUB_TOKEN` silently left `origin` pointed at the
  upstream clone and `git push origin main` pushed straight there. When
  visibility can't be verified (no `gh`, PAT scope, network), it now warns
  loudly instead of silently assuming "not public".

### Fixed

- `github-commit` was documented in `skills/github/SKILL.md` but never shipped
  as a script, so bootstrap had nothing to put on `PATH`. Extracted it to
  `skills/github/github-commit` and symlinked it in `bootstrap.sh`.
- The per-turn `<dynamic_context>` block broke `syncLogToSessionManager`'s
  dedup (it only stripped a leading timestamp) and left every past turn's
  stale memory/MCP snapshot baked into history. Both the dynamic_context
  stripping in dedup comparisons and in reloaded history are now handled.
- `stripDynamicContext`'s block-closing match is now greedy so it can't be
  fooled by MEMORY.md content that happens to quote the literal closing tag.
  Post-run auto-compaction also strips the current turn's still-raw block
  before summarizing, instead of feeding the summarizer a full memory dump.

## [1.3.1] - 2026-08-12

### Fixed

- `IRIS_CORE_SIGNING_FINGERPRINT` pinning (`scripts/verify-tag-signature.sh`)
  deleted the pinned key's own subkey while removing other keys from the
  keyring, and `gpg --delete-keys` on a subkey fingerprint removes the whole
  certificate — so pinning broke for any real key with an encryption subkey
  (the GPG default). Fingerprint collection is now scoped to primary (`pub`)
  keys only.

## [1.3.0] - 2026-08-11

### Security

- Verification logic moved to `scripts/verify-tag-signature.sh`, shared by
  `install.sh` and the manual submodule-upgrade steps in `docs/RELEASING.md`.
  `IRIS_CORE_SIGNING_FINGERPRINT` now restricts trust to the pinned key
  itself (previously it only checked the first key in the fetched keyring,
  while `verify-tag` would accept a signature from any key alongside it) and
  compares case-insensitively.

### Fixed

- Image attachments were silently dropped instead of read, on any model
  declared `"input": ["text"]` in `models.json` — including `Kimi-K2.5` and
  `Kimi-K2.6` in `data/models.json.template`, despite both being natively
  multimodal. `pi-ai` filters image content out of the request in every
  provider module (`openai-completions`, `anthropic`, `google-shared`,
  `mistral`, `openai-responses-shared`) based on `model.input`, with no
  signal back to the caller — so a user-sent photo vanished with no trace,
  and the `read` tool's image branch claimed `"Read image file [...]"` while
  the image itself never reached the model, leaving it to confabulate the
  contents. `data/models.json.template`'s Kimi entries now declare
  `["text", "image"]`. For any model still declared text-only (e.g. a
  `custom`-provider endpoint from `bootstrap.sh`, which defaults new custom
  models to `["text"]`), inbound image attachments are now diverted to a
  `<dropped_image_attachments
  reason="...">` block instead of being base64'd into a doomed `ImageContent`
  block, and a warning is logged; the `read` tool does the same for an
  in-conversation image read, returning an explicit "cannot be read this
  way" text result instead of a fabricated success. `createIrisTools()` and
  `createReadTool()` now take an `IrisToolsOptions`/`ReadToolOptions` with
  `supportsImageInput`, derived from `model.input` at runner construction
  (moved earlier in `agent.ts` so tools are built after the model is known).

## [1.2.0] - 2026-08-05

Streaming bridge replies, Langfuse observability, deterministic `@agentname`
routing, and a much simpler `spawn-agent` default. First release on the
`engine/` + `transports/` + `broker/` layout to also ship the credential broker
and MCP support as documented profiles.

### Added

- Streaming bridge replies with progress passthrough (#128). A sub-agent request
  sent with `Accept: application/x-ndjson` gets a chunked NDJSON stream —
  `accepted`, `status`, and `heartbeat` lines, then one terminal `final`/`error`
  — instead of one blocking JSON body, so a run of any length reaches the caller
  and its progress is visible while it works. Slack and Telegram show a
  placeholder that updates in place (throttled) and is replaced by the reply; the
  Web UI gets `status` frames. `callAgentBridge()` streams by default and takes
  an options object (`{conversationKey, onStatus, timeoutMs, stream}`); the old
  positional form still works, and a request without the header still gets the
  original single-JSON response, so `curl … | jq -r '.text'` and older
  sub-agents are unaffected. The fixed 60s ceiling is replaced by
  `IRIS_BRIDGE_IDLE_TIMEOUT_MS` (180s no-progress) and `IRIS_BRIDGE_MAX_MS`
  (10min hard cap); see `docs/sub-agents.md`.

- Langfuse tracing, session-correlated (#133). Each turn emits one trace tagged
  with the Iris session id (`SESSION-<uuid>` channels trace under the bare
  UUID), a generation per assistant message with token/cost detail, and a `TOOL`
  observation per tool call. Enabled by `LANGFUSE_PUBLIC_KEY` /
  `LANGFUSE_SECRET_KEY`; off and inert otherwise, and ingestion failures never
  affect a run. `LANGFUSE_CAPTURE_IO=false` records cost/token/tool telemetry
  without prompt, reply, or tool payloads. `POST /sessions/:id/message` now also
  returns `sessionId`. See `docs/observability.md`.

- Skills may now declare `secrets: [NAME, ...]` in their `SKILL.md`
  frontmatter — the secret names their script actually resolves (#125).
  `search-web`, `github`, `send-email`, and `transcribe-audio` declare
  theirs. `spawn-agent` reads these when a skill is attached to a new
  sub-agent and carries them into that agent's `agents.json` `secrets`
  allow-list, instead of the skill failing silently the first time it's
  invoked. See `docs/skills.md`.
- Deterministic `@agentname` bridge routing for Slack and Telegram
  (`parseAgentMention()` in `iris-runtime/src/engine/bridge.ts`, wired into
  `slack.ts`'s `app_mention`/`message` handlers and `telegram.ts`'s
  `handleUpdate`). A message opening with a name registered in `agents.json`
  now bypasses Iris's own LLM turn entirely — the transport calls
  `callAgentBridge()` directly and posts the reply itself on the same
  channel/thread — mirroring how the Web UI transport already worked via its
  `?agent=` param. Previously Slack/Telegram had no `@mention` detection code
  at all; delegation only happened when Iris's LLM inferred intent from her
  own system prompt (`engine/agent.ts`), which still runs as a fallback for
  messages that don't use a leading `@name` prefix or don't match a known
  agent. `docs/sub-agents.md` and `skills/spawn-agent/SKILL.md` previously
  described `@agentname` as literal-text HTTP routing for all transports,
  which was only ever true for the Web UI — corrected to describe the actual
  per-transport behavior.
- `spawn-agent` simplified: the default path now provisions a plain systemd
  service (`agents/service-bootstrap.template.sh`) instead of a Terraform-managed
  Docker container — no image build, no `terraform apply`, active in about a
  second, reusing the same already-built `iris-runtime` binary Iris herself
  runs. Docker/Terraform (`terraform/modules/agent`) becomes an explicit
  `--mode=docker` opt-in for agents that need container isolation. Bridge
  registration (`/iris/data/agents.json`) is now an automatic, unconditional
  step of `spawn-agent` via a new shared helper, `agents/lib/register-bridge.sh`
  (`flock`-protected read-merge-write, plus auto bridge-port assignment) —
  previously nothing in the skill actually wrote this file, so `@agentname`
  routing silently didn't work despite `bridge_port` being configured on the
  container. `github-commit` is now gated on a GitHub PAT actually being
  configured (`agents/lib/register-bridge.sh has-pat`) and skipped cleanly
  when absent, rather than attempted unconditionally. Self-heal and starter
  skills are no longer mandatory scaffolding — `--with-self-heal` and
  `--with-skill=<name>` add them only when explicitly requested. Also fixes
  `terraform/modules/agent`'s `null_resource.build_image`, which ran a full
  `npm run build && docker build` on every single new agent (a fresh Terraform
  resource address each time) even though the resulting `iris-runtime:local`
  image is identical across agents; the build is now a single shared
  `null_resource.iris_runtime_image` in `terraform/main.tf` (gated behind
  `var.enable_docker_agents`, default `false`, so non-docker installs never
  pay the cost), with each agent module depending on it instead of rebuilding.
- Verbose tool-call/thinking output on Slack and Telegram is now off by default. Previously every `tool_execution_end` and chain-of-thought chunk was posted as a Slack thread reply or, on Telegram (no real threads), a new flat message in the same chat — every tool-heavy run spammed the conversation. Runs now show a single status line that updates in place as Iris works (`ctx.setStatus`, a new optional `MessageContext` capability, reusing each transport's existing `updateMessage`) and gets replaced by the final answer, same as the existing "Thinking..." placeholder pattern. Full per-tool-call detail, thinking dumps, and the per-run usage summary are still available by toggling verbose mode: `verbose on`/`off`/`status` on Slack (any DM or `@iris` mention — deliberately not gated behind admin mode, since this is a UX preference, not a destructive command like `stop`/`compact`/`reset`) or `/verbose on|off|status` on Telegram. Global default via `IRIS_VERBOSE_TOOLS`; per-channel override persisted to that channel's `settings.json`.
- `bootstrap.sh` now prompts for a Perplexity API key ("Set up web search (Perplexity)?", default No) alongside the existing optional Resend/GitHub prompts, seeding it as `PERPLEXITY-API-KEY` (Key Vault path) or writing `PERPLEXITY_API_KEY` to `/iris/.env` (zero-cloud path) — previously the `search-web` skill's key had to be added by hand after install, with no bootstrap step at all. Added to `secret-store.ts`'s `SENSITIVE_ENV_VARS` and `docs/secrets.md`'s migration list so `iris-secret import-env` and store/proxy mode pick it up like every other bootstrap-seeded credential.
- `mistral-medium-latest` (Mistral Medium 3.5) added to the Mistral provider's model list in `data/models.json.template` and to the inline model generator in `bootstrap.sh`, alongside the existing `devstral-medium-latest`/`mistral-large-latest` entries (#113). Routed through the same `openai-completions` provider module and `compat: { supportsStore: false }` flag as the other Mistral models — config-only, no new SDK integration. Configured with a 256k context window and `["text", "image"]` input (Mistral Medium 3.5 is multimodal and has a larger context window than `mistral-large-latest`'s 128k). The bootstrap provider-menu description for option 6 is updated to `Mistral Large / Medium / Devstral` so the new model is discoverable. `docs/configuration.md` notes the new entry.

### Security

- `install.sh` now runs `git verify-tag` on release tags (#132), checking
  against the maintainer's GPG key fetched from `https://github.com/<user>.gpg`
  (`IRIS_CORE_SIGNING_GH_USER`, default `katrohit`). Branches and installs with
  no key/gpg available skip with a notice; a bad or missing signature on a `v*`
  tag aborts. Pin the key with `IRIS_CORE_SIGNING_FINGERPRINT`, or bypass with
  `IRIS_SKIP_TAG_VERIFY=1`. See `docs/SETUP.md` and `docs/RELEASING.md`.

### Changed

- `docs/overlay.md` keeps overlay+submodule as the default and now documents core code
  changes too: fork to contribute upstream, private mirror when the change can't be
  published, with the upgrade path for each. `bootstrap.sh` advises rebasing onto a
  release tag instead of merging `upstream/main`, and fetches `--tags` so that works.

- `IRIS_GITHUB_ORG`/`IRIS_GITHUB_REPO` guidance in `bootstrap.sh`, `README.md`,
  `docs/SETUP.md`, and `docs/configuration.md` no longer offers a fork of `iris-core` —
  a fork of a public repo is always public, and Iris's memory lands in that repo.

- Removed a dead `if/else` in `formatToolArgs()` where both branches were identical (#74); the misleading comment above it was replaced with one pointing at `logToolStart`, which does the actual multi-line indenting.

### Fixed

- Startup no longer re-dispatches stale interrupted runs. `resumeInterruptedRuns()`
  treated any last user message followed only by placeholders as an interrupted run,
  so a service that had been down for hours — or an agent that legitimately finished
  with `[SILENT]`, leaving only placeholders — caused hours-old requests to be acted
  on at restart. Re-dispatch is now capped by
  `IRIS_INTERRUPTED_RUN_MAX_AGE_HOURS` (default `4`); stale placeholders are still
  deleted from the channel, only the LLM run is suppressed. Ported from
  `30Signals/iris-core@c3a3e7c`. See `docs/configuration.md`.

- Sub-agent bridge replies are no longer silently lost (#128). The engine now
  resolves any still-pending bridge request after a run — from the run's own
  output or an explicit `(run failed: …)` — instead of leaving the caller to time
  out with nothing, and the events watchers are constructed before the bridge
  server so a request accepted during startup isn't dropped as a stale event.
  `BridgeTransport` also keeps progress markers (`_→ running bash_`) out of its
  accumulated text, so neither that reply nor a `POST /sessions/:id/message`
  response carries them.

- `skills/spawn-agent/SKILL.md`'s Step 3 told callers to "fill in AGENT_NAME
  and BRIDGE_PORT" in the copied bootstrap script with no prescribed method;
  doing it as two concurrent edits to the same file raced and silently
  clobbered one substitution back to its placeholder (`AGENT_NAME` reverted
  to `<your-agent>`, producing `Invalid unit name "iris-agent-<your-agent>"`
  on start). Step now specifies a single `sed` pass for both placeholders.
  Its Step 5 verify also curled `<port>/health`, but `<port>` is the bridge
  server (`POST /bridge` only, 404s on anything else) — `/health` is served
  by the internal API on `IRIS_API_PORT` (`BRIDGE_PORT+100`). Fixed for both
  service mode and `--mode=docker` (the latter isn't host-reachable at all;
  verify via `docker exec ... curl`). Its `agents/...` command blocks were
  also all relative paths with no stated base — Iris's own working directory
  is `/iris/data`, not the repo checkout, so every one of them resolved
  against the wrong directory (`ls`/`cat` came back empty, only found via
  `find /iris -name ...`). Now opens with a `cd "${IRIS_REPO_DIR:-/iris/repo}"`
  preamble, matching `skills/github/SKILL.md` / `skills/terraform/SKILL.md`.
- `BridgeTransport.replaceMessage()` (how the engine delivers a run's final
  answer) was a no-op, so a bridge-only sub-agent's HTTP caller never got its
  response and the request hung until the 60s timeout even though the agent
  had already generated the reply. `postMessage()` now resolves the pending
  request too, for callers that post directly. `startBridgeServer()` also
  leaked its 60s per-request timer when event-file writes failed (missed
  `clearTimeout`), and now returns the underlying `http.Server` so it can
  actually be shut down (tests; no behavior change for `main.ts`'s call).
- `agents/service-bootstrap.template.sh` gave every sub-agent zero LLM key,
  no `models.json`, and left `IRIS_API_PORT` unset (colliding with Iris's own
  port 3000, `EADDRINUSE`). It now resolves the correct provider's key from
  `/iris/.env` (per-provider env var name, not a uniform guess) as its own
  `Environment=` line, symlinks `models.json`, and assigns each agent a
  distinct `IRIS_API_PORT`.
- `@agentname` bridge requests reused a fresh random ID per call, so every
  mention landed in a new sub-agent session directory with no memory of the
  prior turn. `callAgentBridge()` now accepts a stable conversation key
  (Slack channel+thread, Telegram channel, web session), reused as the
  session ID across repeated mentions from the same origin.
- `agents/service-bootstrap.template.sh` (host/systemd sub-agents) now
  resolves `IRIS_PROVIDER`/`IRIS_MODEL` from `/iris/.env` at bootstrap time
  and embeds them as literal `Environment=` lines, and its warning against
  `EnvironmentFile=/iris/.env` now explains systemd's last-wins merge order —
  a prior fix's `Environment=TELEGRAM_BOT_TOKEN=` clear was silently undone
  by exactly this pattern on a live agent.
- Sub-agents could end up authenticating with Iris's own Slack/Telegram bot
  credentials, causing two processes to fight over the same Socket Mode
  connection / Telegram `getUpdates` poll (Telegram returns 409 "terminated
  by other getUpdates request" to whichever loses) — symptom: the sub-agent
  intermittently stops responding, with no obvious error. Root cause:
  `terraform/modules/agent/main.tf`'s `docker run` always passed `--env-file
  /iris/.env` (secrets_mode `"env"`, the default), injecting
  `IRIS_SLACK_APP_TOKEN`/`IRIS_SLACK_BOT_TOKEN`/`TELEGRAM_BOT_TOKEN` into
  every container regardless of that agent's own `slack_app_token`/
  `slack_bot_token` module variables — leaving them unset did nothing to
  clear what `--env-file` had already injected, and there was no per-agent
  Telegram token variable at all. The module (and the equivalent manual
  `agents/bootstrap.template.sh`) now always pass these three explicitly,
  even empty, which — applied after `--env-file` — clears them back out
  unless the agent was given its own distinct value; added a new
  `telegram_bot_token` variable alongside the existing Slack ones. (Caveat:
  on Key-Vault-profile installs, this alone isn't sufficient if the vault
  holds a secret under the exact same name as Iris's own token — see the
  comment in `terraform/modules/agent/main.tf` and `docs/sub-agents.md` for
  the `secrets_mode = "store"/"proxy"` mitigation.) `agents/service-bootstrap.template.sh`'s
  header comment wrongly claimed this new service-mode path inherits
  `/iris/.env` "the same way iris.service does" — it doesn't (different
  `WorkingDirectory`, so dotenv resolves nothing there), which is intentional
  and safe; corrected the comment and added the same credential-isolation
  warning next to its optional Slack/Telegram `Environment=` example.
- `bootstrap.sh` silently exited (no error message, straight back to the shell prompt) immediately after picking a provider whenever `/iris/.env` already existed but had no matching credential line yet — hit on any re-run where you switch to `azure-foundry` or `custom` after a prior install with a different provider. Under the script's `set -euo pipefail`, `EXISTING_FOUNDRY_KEY=$(grep ... "$IRIS_DIR/.env" | head -1 | cut -d= -f2-)` (and the equivalent `custom`-provider and Foundry-account-from-`models.json` lookups) exited non-zero via `grep` finding no match, and `pipefail` propagated that through `head`/`cut` even though they succeeded — `set -e` then killed the script since the assignment sits in the `if`'s body, not its condition, with no `die()` call to explain why. All four lookups now end in `|| true` so a missing existing-credential line is treated as "nothing to reuse" instead of a fatal error.
- `/reset`/`/clear` didn't actually clear anything for the running process. Channel runners (and the `SessionManager` each one owns) are cached one-per-channel for the life of the `iris` process (`getOrCreateRunner`) — `SessionManager` keeps its entries purely in memory and never re-reads `context.jsonl` on its own, so `reset()`'s `writeFileSync(contextFile, "")` was truncating a file nobody in the live process was about to re-read: the very next message rebuilt `agent.state.messages` straight from the untouched in-memory entries via `buildSessionContext()`, restoring the full pre-reset conversation immediately — no restart, no `log.jsonl` involved. `reset()` now also calls `sessionManager.setSessionFile(contextFile)`, which forces a reload from the now-empty file and re-establishes a fresh session header.
- With that fixed, a second issue became reachable: `syncLogToSessionManager()` (runs before every reply to pick up messages logged in `log.jsonl` while Iris was offline/busy — `log.jsonl` is the channel's permanent, never-pruned record and is deliberately left alone by reset) would see the now-genuinely-empty session and treat every line in `log.jsonl` as unsynced, replaying the entire pre-reset conversation straight back in anyway. Symptom of both bugs together: `last_prompt.jsonl` (a raw debug dump of the live session, not itself a cause) kept showing old conversation history after a reset, and reset conversations silently ballooned back to full size — worsening the smaller-model reliability/latency issues in #109. `reset()` now writes a `.reset-watermark` timestamp per channel, and `syncLogToSessionManager()` skips any `log.jsonl` entry at or before it, so only genuinely new post-reset messages replay.
- `/clear` is now accepted as an alias for `/reset` on Telegram (slash command) and Slack (bare admin-command text) — previously only `/reset` cleared history, so `/clear` (the convention in Claude Code, ChatGPT, etc.) silently fell through as an ordinary chat message instead (#109).
- `buildSystemPrompt()` (`agent.ts`) told the agent its channel directory was `${workspacePath}/${channelId}` — omitting the `telegram/`/`slack/` transport subdir that `resolveChannelDir`/`resolveChannelPath` (`store.ts`) actually use on disk (e.g. real path `workingDir/telegram/tg-12345`, documented path `workingDir/tg-12345`). Both the "Workspace Layout" tree and the "Store skills in `${channelPath}/skills/`" instruction used this wrong path, so an agent creating files relative to its documented channel dir (e.g. `mkdir scratch`) wrote them to a bogus flat directory alongside — not inside — the real per-transport channel dir. The Docker-mode `translateToHostPath()` container-path prefix (`/workspace/${channelId}/`) had the same bug, since the whole `workingDir` is bind-mounted to `/workspace` (not just the one channel). Both now build the channel path via `resolveChannelPath(channelId)`.
- `workingDir/data/` — the metadata subfolder holding `sessions.json`, `mcp.json`, `channels.json`, and `telegram-owner.json` — stuttered into `<install>/data/data/...` on every standard install, since `workingDir` itself is conventionally named `data` (e.g. `/iris/data`). Renamed the subfolder to `meta/` (`sessions.ts`, `mcp/config.ts`, `slack.ts`, `telegram-claim.ts`); `main.ts` migrates any existing `workingDir/data/` to `workingDir/meta/` automatically on startup if `meta/` doesn't already exist.
- `bootstrap.sh` only symlinked `get-secret`/`set-secret` onto `PATH` (`/usr/local/bin`), even though `schedule`, `self-heal`, `send-email`, `serve-public`, and `status` are documented and invoked the same way — as bare commands — with the same missing-PATH problem: every bare call failed `command not found` and relied on the model recovering via the skill's absolute path. `search-web` and `transcribe-audio` had a second gap on top of that: their documented command name doesn't match their script's filename (`search.sh`, `transcribe-audio.sh`), so `bootstrap.sh` now symlinks all seven onto `PATH`, naming the two mismatched ones after the documented command rather than the source file. `docs/skills.md` documents the convention so new skills don't regress it. Also removes `skills/serve-public/serve-public.sh`, a byte-identical, unreferenced duplicate of `serve-public/serve-public`.
- `install.sh` resolved the latest release tag via `git ls-remote` before checking whether `git` was installed — only the later `git clone`/`git -C` calls were guarded by the "install git if missing" check. On a fresh VM without `git` (e.g. Oracle Cloud's default Ubuntu image), this hit Ubuntu's `command-not-found` handler, which tries a network lookup to suggest a package; on hosts with restrictive outbound firewall rules (Oracle's default security list allows inbound SSH only), that lookup hangs indefinitely instead of failing fast, making the installer appear stuck at "Resolving latest release tag" with no error. The git-presence check now runs before the first `git` invocation.
- `search-web`'s error handler (`skills/search-web/search.sh`) unconditionally blamed Azure Key Vault ("not found in Key Vault", "Set it with: az keyvault secret set...") whenever `get-secret PERPLEXITY-API-KEY` failed, regardless of which secrets backend (env, store, broker) actually resolved it — on the zero-cloud default (`env` mode, no `IRIS_KEY_VAULT`), Key Vault was never even tried, so the message sent operators debugging the wrong system. It also masked the actual common cause: `.env` is only read once at `iris-runtime` process startup (`dotenv/config`), so adding a key to `/iris/.env` after the service is already running — including via the agent's own shell/file tools, since `set-secret`/`PUT /secrets/:name` has no writable backend in `env` mode — has no effect until `iris.service` is restarted. Error message now points at `set-secret` and the `.env`-requires-restart gap instead of assuming Key Vault; `docs/secrets.md` documents the restart requirement.
- `bootstrap.sh`'s "Add GitHub token for repo access?" prompt defaulted to Yes (`confirm` with no explicit default arg falls back to `y`) while every other optional integration (Slack aside, which is a core transport) — Resend, and now Perplexity — defaults to No. A GitHub PAT isn't needed for a basic install (it's only for Iris's self-extension/PR features), so accepting the default at an unattended or fast-clicked `--setup` run opted users into a flow they likely didn't intend. Now defaults to No, matching the rest of the optional-integration prompts.
- An invalid or revoked `TELEGRAM_BOT_TOKEN` (or no network path to `api.telegram.org`) crashed the entire `iris` process: `TelegramBot.start()` throws from its `getMe` call, and `main.ts` awaited it unguarded, so Slack, the bridge, and the web UI died alongside Telegram even though they were fine. `start()` is now wrapped in try/catch — the failure is logged clearly (`[telegram] Failed to start Telegram transport; Telegram disabled.` plus the underlying error), the broken transport is dropped from the registry so `routeEvent` stops dispatching to it, and the process continues with whatever other transports are configured (#90). The claim/QR flow and the `SIGINT`/`SIGTERM` `tgBot.stop()` handlers are skipped (nothing to stop). A token that's simply absent still prints the existing "Telegram token not set — Telegram transport disabled" message. Complements the `[1.1.0]` bootstrap-side fix that verifies the token live via `getMe` at install time — this is the runtime-side resilience for tokens that go bad later (revoked, rotated, network partition).

### UPGRADING

- **Workspace metadata moved from `<workspace>/data/` to `<workspace>/meta/`.**
  This holds `sessions.json`, `mcp.json`, `channels.json`, and
  `telegram-owner.json`. `main.ts` migrates an existing `data/` to `meta/`
  automatically at startup when `meta/` doesn't already exist, so no manual step
  is needed — but the migration only runs once, and anything that references
  `<workspace>/data/channels.json` by absolute path (your own scripts, a
  sub-agent's mount, a systemd unit) must be repointed at `meta/`.
- **Verbose tool-call and thinking output is now off by default.** A run shows a
  single status line that updates in place instead of posting every tool call and
  thinking chunk. Restore the old behaviour globally with `IRIS_VERBOSE_TOOLS=1`,
  or per channel at runtime with `verbose on` (Slack) / `/verbose on` (Telegram).
- **`spawn-agent`'s default path no longer uses Terraform or Docker.** It now
  provisions a plain systemd service and registers it on the bridge. Pass
  `--mode=docker` for the previous container path. Existing agents are unaffected.
- **Interrupted runs older than 4 hours are no longer re-dispatched at startup.**
  Previously any last user message followed only by placeholders was replayed on
  restart regardless of age, so a long outage would act on stale requests. Tune
  or disable with `IRIS_INTERRUPTED_RUN_MAX_AGE_HOURS` (default `4`; set it very
  high to always resume). Stale placeholders are still cleaned up either way.
- **`skills/serve-public/serve-public.sh` was removed** — it was a byte-identical,
  unreferenced duplicate of `serve-public/serve-public`. Anything invoking the
  `.sh` name should call `serve-public` instead.
- **Re-run `bootstrap.sh` to pick up new `PATH` symlinks.** `schedule`,
  `self-heal`, `send-email`, `serve-public`, `status`, `search-web`, and
  `transcribe-audio` are now symlinked into `/usr/local/bin`; without a re-run,
  their documented bare-command form still costs a failed call per invocation.

## [1.1.0] - 2026-07-22

### Added

- `bootstrap.sh` verifies the Telegram bot token live against `getMe` right after you paste it, instead of writing it to `/iris/.env` unchecked and only surfacing a bad token as a runtime crash later (see #90). A masked terminal prompt (`read -s`) gives no visual feedback on a mangled paste, which is especially easy to hit typing/pasting a token from a phone; bootstrap now shows `✓ Verified: connected as @<bot username>` on success, or the Telegram API's rejection reason and a re-prompt on failure, so a bad token is caught immediately instead of at runtime. Docs: `docs/SETUP.md` Telegram Setup section updated.
- DeepSeek and Mistral (including Devstral) as first-class LLM providers, alongside a rename of the Azure AI Foundry provider from `foundry-e2` to `azure-foundry` (issue #86). `data/models.json.template` gained `deepseek` and `mistral` provider blocks, both routed through `pi-ai`'s `openai-completions` provider module (`DEEPSEEK_API_KEY`/`deepseek-chat`/`deepseek-reasoner`, `MISTRAL_API_KEY`/`devstral-medium-latest`/`mistral-large-latest`) — config-only, no new SDK integration. Mistral requires `"compat": { "supportsStore": false }` alongside it; see the Fixed entry below for why. `bootstrap.sh` gained matching menu options, API-key prompts, and models.json generation branches. The `foundry-e2` → `azure-foundry` rename (a leftover from the original `eastus2` install) is a breaking key change for anyone with a hand-edited `models.json`, but `bootstrap.sh` migrates `IRIS_PROVIDER=foundry-e2` and the `FOUNDRY_E2_KEY`/`FOUNDRY-E2-KEY` secret to the new names automatically on re-run (`.env` sourcing and Key Vault fetch both fall back to the old names).
- `custom` bootstrap provider option for any other OpenAI-compatible endpoint (Kimi/Moonshot direct, self-hosted vLLM/Ollama, etc.) — prompts for a short provider name, base URL, API key, and exact model id, and generates an `openai-completions` provider block under that name (`CUSTOM_API_KEY`/`CUSTOM_BASE_URL`/`CUSTOM_PROVIDER_NAME` persisted in `/iris/.env` so re-running `--setup` reuses them). `IRIS_PROVIDER` is written as the sanitized provider name itself, not the literal string `custom`.
- `iris-broker`'s gateway service map (`BUNDLED_SERVICES`) now covers `deepseek` and `mistral` (fixed public API base URLs, `Authorization: Bearer` header) and `azure-foundry`, whose per-install account subdomain is read from a new `AZURE_FOUNDRY_ACCOUNT` broker env var — `bootstrap.sh` writes it into `/iris/broker/broker.env` when `IRIS_PROVIDER=azure-foundry`. Previously only `anthropic`/`openai` (plus `resend`/`github`/`slack`) were bundled, so proxy-mode (`IRIS_SECRETS_MODE=proxy`) installs on the three newer LLM providers had no gateway route and had to hand-write `services.json` themselves. `amazon-bedrock` is intentionally not bundled — it authenticates via AWS SigV4 request signing, which the header-injection gateway can't express; it still works under `store`/`proxy` mode for secret storage, just not through `/proxy/:service`.
- Telegram claim flow now renders the one-time claim token as a scannable QR code alongside the plaintext token — both in `bootstrap.sh`'s claim box (shelling out to the `qrcode-terminal` module already installed under `iris-runtime/node_modules`, resolving the bot's `@username` via `getMe`) and in the runtime's own `journalctl` output on every startup/restart. The QR code encodes a `t.me/<bot>?start=<token>` deep link rather than the bare token, so scanning it opens a chat with the bot's `/start <token>` message pre-filled — one tap on Send claims it, no typing or copy/paste required (the claim gate now unwraps the `/start <token>` command form in addition to accepting the bare token). An unclaimed bot also replies with a pointer to check the terminal for the claim token instead of silently ignoring any message that isn't a valid pending token (IRIS-92).

### Fixed

- `bootstrap.sh` re-runs without `--setup` and without an explicit `--keyvault`/`--no-keyvault` (e.g. `bootstrap.sh --secrets-mode=proxy`) fell through `NO_KEYVAULT`'s hardcoded `false` default into the Key Vault code path, forcing an unwanted `az login` on installs that never used Key Vault. Worse, that path's non-setup "restore mode" branch only restores `IRIS_PROVIDER`/`IRIS_MODEL`, not the LLM API key vars — so the real key got silently overwritten with an empty string in `/iris/.env` before a secrets-mode migration could pick it up, breaking the LLM call entirely with no error at prune time. Re-runs now infer `NO_KEYVAULT` from the existing install's `IRIS_KEY_VAULT` (empty → `/iris/.env` path, set → Key Vault path with that vault) whenever neither flag is passed explicitly, keeping re-runs on whichever path the install already uses.
- `get-secret`/`set-secret` are documented and used by several skills (`send-email`, `github`, `transcribe-audio`, etc.) as bare commands, but nothing put either on `PATH` — the sandbox executor spawns `sh -c "<cmd>"` with the plain inherited `PATH`, and only `iris-secret` was symlinked into `/usr/local/bin`. Every bare `get-secret NAME` call failed with `command not found`, relying on the model noticing the failure and falling back to the skill's absolute path (`/iris/data/skills/get-secret/get-secret`) instead — which works, per `pi-coding-agent`'s own skill-loading system prompt guidance, but adds a failed call and a recovery step to every single invocation. `bootstrap.sh` now symlinks both into `/usr/local/bin`, same as `iris-secret`, so the documented bare-command usage actually works.
- `bootstrap.sh` wrote `/iris/.env` via `sudo tee` (root-owned) and only `chmod 600`'d it afterward — never `chown`'d it back to `$TARGET_USER`. `iris.service` runs as `User=$TARGET_USER` and reads its config purely via `dotenv/config` at process startup (the unit has no `EnvironmentFile=`), so it silently couldn't read its own `.env` at all: `dotenv` swallows the read error, every setting falls back to its hardcoded default (`IRIS_PROVIDER`/`IRIS_MODEL` become `anthropic`/`claude-sonnet-4-5` regardless of what was configured), `IRIS_SECRET_BROKER_URL` is never set so the broker becomes unreachable, and Telegram/Slack tokens resolve to nothing — with no error message pointing at the actual cause. Manifested as the Telegram claim-token flow timing out with a misdiagnosed warning (blamed `/iris/data/data/` ownership, which was never the issue — Telegram's transport never even initialized). `bootstrap.sh` now `chown`s `/iris/.env` to `$TARGET_USER` right after writing it, and the claim-file timeout warning now points at `/iris/.env` ownership too.
- `getApiKey()` in `agent.ts` could send a `pi-coding-agent` internal placeholder string as the literal API key. `resolveConfigValue()` (vendored, in `resolve-config-value.js`) falls back to echoing its raw config string (e.g. `"MISTRAL_API_KEY"`) when the env var it names isn't set: `process.env[config] || config`. `models.json`'s custom providers (`azure-foundry`, `deepseek`, `mistral`, `custom`) configure `"apiKey"` as an env var name, so once `store`/`proxy` secrets mode scrubs that var from `process.env` after migrating the real key to the secret store, `getApiKeyAndHeaders()` reports `ok: true, apiKey: "MISTRAL_API_KEY"` (the literal env var name, not a real key), and the broker/env fallback below it never ran, since `auth.ok && auth.apiKey` was already satisfied by the garbage string. The request then went out with that literal string as the bearer token; the provider's API 401s fast, but the streaming client doesn't surface a non-200 response as an error, so the run hung indefinitely with nothing in the logs — the same class of symptom `eaf0648` investigated for the native Mistral provider, but a distinct cause hitting the already-fixed `openai-completions` path specifically under `store`/`proxy` mode. `getApiKey()` now reads `models.json`'s configured `"apiKey"` field itself and treats a returned `apiKey` that exactly matches that raw config string as unresolved, falling through to the broker/env lookups instead.

### Removed

- `bootstrap.sh` no longer runs an unconditional `gh auth login` device-code flow as step 3 of every install path, including the zero-cloud `--setup --no-keyvault` quickstart (IRIS-122). It wasn't referenced by the README quickstart, blocked the curl-pipe promise of `install.sh` with an interactive GitHub login most installs don't need, and the `GH_USER` it fetched via `gh api user` was never used downstream. GitHub access for Iris's self-extension/PR features is still covered by the existing optional "Add GitHub token for repo access?" prompt (`GITHUB_TOKEN`, fine-grained PAT), unchanged. `docs/SETUP.md` Option 1 step list updated to match.
- Trimmed the `iris-runtime` Docker image from 2.75GB to ~930MB: dropped the unconditional Azure CLI install (693MB) — `az` runs on the host, installed by `bootstrap.sh` only on the Key Vault paths (Options 2/4 in `docs/SETUP.md`), and sub-agent containers mount `~/.azure` only when a bootstrap opts in (`agents/bootstrap.template.sh`); dropped the `wkhtmltopdf`/`xvfb`/`weasyprint`/`pypdf` PDF-generation stack (633MB) — unreferenced by any skill or `src/` code (the documented markdown→PDF self-extension demo in the README uses `pandoc`, never installed here); dropped the unused `@mariozechner/pi-web-ui` dependency from `iris-runtime/package.json` — never imported by `src/` (the reference web UI is hand-written static HTML/CSS/JS per `docs/web-ui.md`), and its own transitive deps (`pdfjs-dist`, `lucide`, `xlsx`, `docx-preview`, `ollama`, `@lmstudio/sdk`) were the single largest chunk of `node_modules`. This also fixes the `scripts/build-firecracker-rootfs.sh` headroom margin having less room to work with on hosts with less free disk.

### Fixed

- A tool call that never completed (e.g. `bash` still running when `IRIS_LLM_TIMEOUT_SECS` fires and `session.agent.abort()` cuts the run) left a trailing assistant `tool_call` in session history with no matching `tool_result`. Every following prompt then resent that malformed history, which most OpenAI-schema providers reject outright (observed as Mistral's `400 status code (no body)`) — and because the resulting error message carries no usable content, the threshold-based auto-compactor's own summarizer call hit the same 400, so it kept "compacting" into an empty `[No conversation provided to summarize]` on every single turn instead of ever recovering. `src/engine/agent.ts` now runs `sanitizeDanglingToolCalls()` before every LLM call (alongside the existing pre-run auto-compaction check): it closes any dangling `tool_call` with a synthetic error `tool_result` and drops empty-content assistant stubs left over from prior aborted/errored attempts, so the request sent to the provider is always well-formed.
- `bootstrap.sh`'s optional GitHub token prompt now also asks which repo Iris
  should push her own skill/sub-agent commits to, storing it as
  `IRIS_GITHUB_ORG` / `IRIS_GITHUB_REPO` (env path: written to `/iris/.env`;
  Key Vault path: seeded as `GITHUB-ORG`/`GITHUB-REPO` and fetched back on
  redeploy) (IRIS-122). Previously these vars were documented in
  `docs/configuration.md`/README but never prompted for or persisted anywhere,
  so the `github` skill's `git remote set-url` silently built an empty
  `.../github.com//.git` URL and every self-commit push failed until an
  operator hand-edited `/iris/.env`. Docs (`README.md`, `docs/configuration.md`,
  `docs/overlay.md`, `docs/SETUP.md`) now spell out that this must be a fork of
  `iris-core` or the operator's own private overlay repo — never the upstream
  `irisworks/iris-core` checkout — so a stock install can't accidentally push
  to the public repo.
- Telegram messages describing an attachment (e.g. "Here is the PDF: `[iris_note.pdf](iris_note.pdf)`") rendered the raw `[text](url)` bracket syntax literally instead of a link, since `toTelegramHtml()` only converted `**bold**`/`_italic_`/`` `code` `` and left markdown links untouched for `parse_mode: "HTML"`. The prompt already told the model not to use link syntax, but it did anyway (a strong LLM habit when referencing a file by name). `toTelegramHtml()` now handles `[text](url)` defensively: an `http(s)` URL becomes a real `<a href>`, anything else (almost always a bare filename — the actual file already went out separately via the `attach` tool) is reduced to just the label text so no broken bracket/paren syntax reaches the chat.
- Telegram replies with tool calls showed the final answer edited into the original "_Thinking..._" message, which stayed at the *top* of the exchange while tool-call updates (posted as separate messages via `respondInThread`) landed *below* it — so the final answer appeared before the steps that produced it, forcing a scroll back up to read it. `replaceMessage` in `createTelegramContext` (`src/transports/telegram/telegram.ts`) now checks whether any tool-call messages were posted (`extraMessageIds.length > 0`): if so, it deletes the "Thinking..." message and posts the final answer fresh at the bottom instead of editing in place, so messages read in chronological order. A simple exchange with no tool calls is unaffected — it still edits the single "Thinking..." message in place, so it doesn't turn into two messages for no reason.
- Every Mistral run got stuck at "Thinking…" forever with nothing in the logs, tracked down through three layers: (1) the default/template model id `devstral-medium-2507` doesn't exist — Mistral's API rejects it with `invalid_model` (400); fixed to `devstral-medium-latest`. (2) `baseUrl` was `https://api.mistral.ai/v1`, but the `@mistralai/mistralai` SDK's native `mistral` provider module (`pi-ai`'s `api: "mistral"`) already appends `/v1` to `serverURL` itself, so requests hit `.../v1/v1/chat/completions` and got a 404 `no Route matched`; fixing the URL to `https://api.mistral.ai` made the SDK's `chat.stream()` call succeed in isolation. (3) Even with both of those fixed, live runs through the full engine (`session.prompt()` → `pi-coding-agent`'s `Agent.prompt()` → `pi-ai`'s native `streamMistral`) still hung indefinitely with no network connection, no CPU activity, and — confirmed via a live V8 inspector attach mid-hang — no error, timeout, or completion ever surfacing, even with `IRIS_LLM_TIMEOUT_SECS` turned down to 15s. Root cause was never isolated inside the vendored native Mistral provider module; the pragmatic fix is to not use it. **`mistral`'s `api` is now `"openai-completions"` instead of `"mistral"`**, with `baseUrl` back to `https://api.mistral.ai/v1` (openai-completions expects the `/v1` suffix, unlike the native SDK) and a required `"compat": { "supportsStore": false }`, since `openai-completions` sends `store: false` by default and Mistral's endpoint 422s on it (`"Extra inputs are not permitted"`) even though the endpoint is otherwise OpenAI-schema-compatible. Verified with a live `streamSimple()` call completing in under a second with real generated content. Do not switch Mistral's `api` back to `"mistral"` without first confirming upstream `pi-ai`/`@mistralai/mistralai` has fixed the native provider hang.
- `scripts/build-firecracker-rootfs.sh` sized the ext4 rootfs at a hardcoded 2048MiB, smaller than the uncompressed `iris-runtime:local` image (2.75GB+), so `tar -xf -` into the loop-mounted image failed partway through with `Cannot write: No space left on device`. The script now exports the container to a tarball first, sizes the ext4 image from the tarball's actual size plus 1024MiB headroom (floored at the previous 2048MiB minimum), then extracts into it.

### Changed

- `bootstrap.sh`'s Telegram prompt now shows an in-terminal setup box (message `@BotFather`, `/newbot`, token format) before asking for the token, mirroring the existing Slack/GitHub setup boxes — previously it jumped straight to `prompt_secret` with no guidance, unlike every other integration. `prompt_secret` now trims leading/trailing whitespace (mobile paste from the Telegram app commonly drags in a stray newline that a masked `-s` prompt gives no way to see), and the Telegram flow extracts the `<numeric id>:<hash>` token via regex if stray text landed on the same line as the paste, echoing back a masked confirmation (`123456789…xyz9 (46 chars)`) so the operator has some feedback that the paste landed correctly before bootstrap continues. The box also now suggests doing the BotFather chat at `web.telegram.org` or the desktop app on the same machine as the terminal — Telegram syncs the chat to every logged-in device, so the token can be copy-pasted locally instead of moved off a phone.
- `install.sh` now defaults `IRIS_CORE_REF` to the latest release tag (resolved via `git ls-remote --tags --sort=-v:refname`) instead of `main`, so the curl-pipe installer pins to a released version rather than whatever last merged to `main` (IRIS-122). Falls back to `main` if no `v*` tags exist on the remote (e.g. a fork with no releases yet). The `IRIS_CORE_REF` env override still works for developers who want a specific branch or tag. The full-repo clone (no sparse checkout) is kept as-is — every top-level directory is load-bearing at runtime (`scripts/`, `skills/` symlinked live into `/iris/data/skills`, `terraform/` for the opt-in cloud profile), and a filtered clone would diverge from the documented overlay/submodule pattern.

## [1.0.0] - 2026-07-21

First tagged release — the tag Phase 3 (iris-30signals migration) pins first. Consolidates the transport refactor (`ChannelTransport` interface, Slack/Telegram/Bridge/Web transports, `src/engine/` + `src/transports/*` layout), MCP server support, the reference web UI, and the release-hygiene/npm-readiness cleanup below.

### Removed

- Skills distribution cleanup: deleted two skills that were internal-install artifacts, not shippable platform skills. `skills/watchdog/` hardcoded a specific install's Slack DM channel ID in four files, read legacy `/iris/data/.secrets/telegram-*` paths no current bootstrap creates, and referenced a `telegram/bot.js` skill that doesn't exist in this repo — its health-check role is replaced by the new generic `status` skill. `skills/promote-skill/` automated a preview→prod promotion flow that no longer exists (`spawn-agent` provisions one container per agent) and probed for `iris-<agent>-prod` container names that don't match current naming; its still-valid checklist (test with a safe case, no hardcoded secrets, kebab-case name, committed before use) is folded into `self-extend` rule 7. Remaining internal residue scrubbed from kept skills: `azure` resource group parameterized as `${IRIS_RESOURCE_GROUP:-iris-rg}`, `send-email` no longer claims the sending domain's DNS is "already configured", `firecracker-agent/SKILL.md` gained the YAML frontmatter every other skill has, and internal agent names in usage examples replaced with neutral ones. The opt-in profile skills (`azure`, `terraform`, `firecracker-agent`) stay in core — they're required by the documented Key Vault/Terraform and Firecracker profiles — but now state "Opt-in … profile only" in their frontmatter `description` (the line injected into the system prompt), and `firecracker-agent` gained the same opt-in banner `azure`/`terraform` already had, so zero-cloud installs aren't steered toward cloud tooling they don't have. No AWS skills exist or were added: Bedrock support is pure env-var provider config, and AWS infrastructure tooling belongs in an install overlay until there's a real AWS profile.

- Pre-release cleanup (IRIS-121): deleted the legacy upstream pi-mom docs that shipped inside `iris-runtime/` — `docs/artifacts-server.md` (documented a feature this runtime doesn't have), `docs/slack-bot-minimal-guide.md`, `docs/sandbox.md`, `docs/new.md` (completed redesign plan), `docs/v86.md` (rejected sandbox evaluation) — plus `docker.sh` (Mom-era container helper; Iris runs via systemd, and `src/sandbox.ts` now prints the equivalent `docker run` command instead of referencing it) and `scripts/migrate-timestamps.ts` (one-time pre-fork data migration). `iris-runtime/README.md` rewritten for `@iris-core/runtime` (it was still the upstream "mom (Master Of Mischief)" README with `MOM_SLACK_*` env vars). Remaining "mom"/"pi-mom" identifiers renamed across `dev.sh` (`iris-dev-sandbox` container), source comments, skills, and `.gitignore`. `docs/events.md` updated to the current transport-agnostic architecture (`ChannelTransport.enqueueEvent`, `IrisEvent`). `agents/start-all.sh` now runs `sync-secrets` only when `IRIS_KEY_VAULT` is configured, so the zero-cloud path no longer invokes a Key Vault sync on boot. `data/README.md` reframed env-var-first (Key Vault as the opt-in profile).

### Added

- Opt-in credential broker (`IRIS_SECRETS_MODE=store|proxy`, default `env` unchanged from today) so secrets don't have to live in plaintext `/iris/.env`, where any agent bash command that runs `env` or `cat /iris/.env` can read and echo every credential the runtime holds. `store` mode adds a local AES-256-GCM encrypted secret store (`engine/secret-store.ts`, Node built-in `crypto`, no new dependency) and scrubs migrated vars from the runtime's `process.env` after transport startup, so shells spawned by `HostExecutor` no longer inherit them. `proxy` mode goes further with a standalone `iris-broker` daemon (`src/broker/`) running as its own systemd unit under a dedicated `iris-broker` system user — a real uid boundary the agent can't cross even under `--sandbox=host` — plus a header-injection gateway (`ANY /proxy/:service/*`, bundled service map for Resend/GitHub/Anthropic/OpenAI/Slack, operator-extensible via `/iris/broker/services.json`) so a secret marked `proxyOnly` can be *used* by the agent without its plaintext ever being readable by any caller, including one holding a valid broker token. Backstopped by a Tier-3 output redaction pass (`engine/redact.ts`, wired into a new `RedactingExecutor` in `sandbox.ts`) that masks any provider-resolved plaintext in command output before it reaches the model or transcripts. The internal API gains `PUT`/`DELETE /secrets/:name` and `GET /secrets` (iris-only; list/metadata never includes values) and a `GET /secret/:name` alias — the URL shape `createBrokerSecretProvider` already fetches, so a sub-agent runtime can point `IRIS_SECRET_BROKER_URL` at its parent and resolve through its own `agents.json` allow-list.
- Out-of-band secret submission, so a credential never has to be pasted into chat (which lands it in LLM context, transcripts, and channel logs). `POST /secret-drops` (iris-only) mints a one-time, expiring capability token; `GET`/`POST /secret-drop/:token` on the web transport (checked before the session-cookie gate — the token in the URL is the auth) renders a minimal form and stores the submitted value, then drops a name-only notification event back into the requesting channel. New `skills/set-secret` is what Iris reaches for instead of asking a user to type a secret in chat (`set-secret request NAME --channel <id>` for drop links, `set-secret NAME` for secrets Iris provisions herself); `skills/get-secret` gained hygiene guidance and 403 semantics for proxy-only/runtime-only secrets.
- `iris-secret` CLI (`src/cli/iris-secret.ts`) for operators over SSH: `init`/`set`/`get`/`list`/`rm`/`import-env --prune`. Values are read from stdin or a hidden TTY prompt, never argv, so nothing lands in shell history or process listings. `bootstrap.sh` gained `--secrets-mode=env|store|proxy`: it generates the key file (and, for `proxy`, the `iris-broker` user, `/iris/broker/`, and the `iris-broker.service` unit), then runs `iris-secret import-env /iris/.env --prune` to move known credential vars (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`, Slack/Telegram/GitHub/Resend tokens, `FOUNDRY_E2_KEY`) out of `.env` — idempotent, and re-runnable on upgrade. `terraform/modules/agent` gained a `secrets_mode` variable (default `"env"`, unchanged behavior): under `store`/`proxy` the container stops receiving `--env-file /iris/.env` entirely and instead gets `IRIS_SECRET_BROKER_URL` pointed at the parent plus a required per-agent token (`unique_api_token` enforced via a Terraform precondition), resolving secrets through its own allow-list instead of inheriting the whole file. Docs: new `docs/secrets.md`.
- `src/index.ts` package entry barrel (IRIS-57): `package.json` has declared `main: ./dist/index.js` / `types: ./dist/index.d.ts` since the npm-readiness work began, but no `src/index.ts` existed — the entry was dangling and `dist/index.js` never got built. The barrel re-exports `createEngine` plus the `Engine`/`EngineConfig`/`EngineTransport`/`ChannelState` and `ChannelTransport`/`MessageContext`/`TransportEvent`/`ToolEvent`/`TransportPromptProfile`/`ChannelInfo`/`UserInfo` types (and `registerPromptProfile`/`getPromptProfile`) a host would need to drive the engine or implement a new transport as a library consumer — the CLI (`bin: dist/main.js`) is unaffected and unchanged. Audited that nothing under `src/` reaches outside `iris-runtime/` at build time: `tsconfig.build.json`'s `rootDir: ./src` already rejects that, and the one runtime (non-TS-import) reference outside `src/` — `vm-manager.ts`'s `resolve(dirname(...), "../../scripts")` — resolves to `iris-runtime/scripts/`, still inside the package. Publishing to npm itself stays deferred (Phase 7); this only keeps the package buildable/importable so the submodule-vs-npm decision stays open.
- Two zero-dependency platform skills aimed at first-time installs. `skills/schedule/` makes the existing events queue (`engine/events.ts`) a first-class capability: `schedule once --channel <id> --at <ISO 8601> --text ...` writes a `one-shot` event, `schedule every --channel <id> --cron <expr> [--tz <IANA>] --text ...` writes a `periodic` one, with `list`/`cancel` subcommands (cancel is a guarded delete — the watcher already treats file deletion as cancellation). `skills/status/` is a read-only health snapshot — `iris.service` state, disk, `iris-*` containers, recent journal errors, and a parameterized stuck-message check against `<workspace>/<channel>/log.jsonl` (channel from argument or `IRIS_STATUS_CHANNEL`, exit 1 when the last human message has no bot response so it can serve as a scheduled probe); each section degrades gracefully where systemd/docker/journalctl are absent, e.g. inside sub-agent containers.
- MCP server support: Iris can connect to [Model Context Protocol](https://modelcontextprotocol.io) servers and expose their tools directly to the model as `mcp__<server>__<tool>`, alongside the built-in tools. Servers are declared in `<workspace>/data/mcp.json` (optional — absent file means zero servers and zero overhead) with two transports: `stdio` (local subprocess) and `http` (remote Streamable HTTP, with header-based auth); secrets are referenced as `${VAR}` and expanded from `.env`, never stored in the config. The config hot-reloads before each message (content-hash gated), so a server added through chat is usable on the next message; connections are lazy and per-server failures are isolated — a bad or unreachable server is reported in the system prompt's new "MCP Servers" section and via the new `GET /mcp/status` internal API route (which refreshes on request, for immediate verification after an edit), never crashing the runtime or blocking startup. Failed servers self-heal with a ~60s retry backoff; tools with schemas AJV can't compile are dropped individually with a log line; tool output is truncated with the same limits as bash output. New `skills/mcp` skill teaches Iris to add/remove/verify servers herself (configure-through-chat, same idiom as `channels.json`), including the security posture: MCP servers run on the host as the iris user outside the bash sandbox, so new servers require operator approval and remote tool descriptions are treated as untrusted input. New module `src/engine/mcp/` (config loader, tool wrapper, connection manager); new dependencies `@modelcontextprotocol/sdk` and `ajv` (already in the tree via pi). Docs: new `docs/mcp.md`.
- Reference web UI (IRIS-113), replacing the bare test page `WebTransport` (IRIS-112) shipped with: plain HTML/CSS/JS (no bundler/framework — see `docs/web-ui.md` for why), thread sidebar (client-side/`localStorage`, no server-side session list), an agent picker for routing a thread to a sub-agent, tool-call cards (collapsible, fed by `onToolEvent`), file attachments (upload + download), and Stop/Compact/Reset buttons. Three small backend additions discovered while building the frontend: `GET /agents` (name/description only — never `bridge_url`/`secrets`) so the picker has something to list; `POST /upload` / `GET /files/:channel/:filename` for attachments, saved via `resolveChannelDir`/`resolveChannelPath` like every other transport's attachments; a `{type: "command", action: "stop"|"compact"|"reset"}` WS frame so admin actions are real buttons instead of parsed chat text, wired to the same `engine.handleStop`/`handleCompact`/`handleReset` Slack's admin mode already uses (not available on agent-routed threads — the bridge protocol has no such concept).
- Built-in web chat transport (IRIS-112): `WebTransport` implements `ChannelTransport` (same interface as Slack/Telegram/Bridge, zero engine edits) over WebSocket, gated by `IRIS_WEBUI_PORT` (off by default). Shared-secret login via `IRIS_WEBUI_PASSWORD` (a door lock, not RBAC — no user accounts/roles). Ships a bare functional test page; the reference UI is IRIS-113, a separate follow-up built against the protocol documented in `docs/web-ui.md`. New `MessageContext.onToolEvent` hook (optional, additive — Slack/Telegram/Bridge unaffected) delivers structured tool-call start/end events instead of the flattened markdown string other transports get, for live-updating tool cards. Threads can target a registered sub-agent directly via `?agent=<name>`, routed over the existing `agents.json`/`bridge_url` HTTP bridge (single request/response — no intermediate tool-event stream, since the bridge protocol doesn't expose one).
- `GET /secrets/:name` internal API route (IRIS-111): agent-scoped secret resolution, replacing direct env-var/Key Vault access inside skills. Backend is pluggable — `env` (default: env var, then Azure Key Vault if `IRIS_KEY_VAULT` is set) or `broker` (proxies to `IRIS_SECRET_BROKER_URL`/`IRIS_SECRET_BROKER_TOKEN`, vendor-neutral — Vault, Infisical, or any HTTP service speaking the same contract). Sub-agents must be allow-listed via a new `secrets` array on their `agents.json` entry (`{"secrets": ["SENDGRID_API_KEY"]}`); Iris herself is unrestricted. Caller identity is derived from the authenticating token (see IRIS-120 below), not a self-reported header. The `get-secret` skill is now a thin client for this route instead of resolving secrets itself — `sync-secrets`/`--env-file /iris/.secrets.env` still work for other consumers but are no longer required for `get-secret`.
- Dispatch regression suite (`iris-runtime/test/`, run via `npm test`, wired into CI): 42 tests porting the synthetic-event harness that verified PR #37's channel-mode consistency fixes into a committed, always-run suite. Covers config resolution (wildcard precedence, unknown-mode rejection), passthrough forwarding shapes, admin commands, leads replay and queue bounds, session creation/gating for thread and interactive-thread modes, single-ack behavior (including on handler errors), and startup resume of interrupted runs. This is the safety net for the upcoming presets-over-flags dispatch rewrite — the suite must stay green (modulo the six-questions decisions) as that work lands.

### Added

- New `docs/writing-a-transport.md` (IRIS-58): the `ChannelTransport` contract for anyone adding a new chat platform (Discord, WhatsApp, ...) — the interface, `MessageContext`'s chunking/threading responsibilities (transport-owned, no shared engine helper), `TransportPromptProfile`, `ownsChannel` routing precedence, registering a transport in `main.ts`, and a pre-PR checklist. Documents that channel-mode dispatch (`resolveDispatch`, `dispatch-config.ts`) is Slack-only today despite being expressed against fully generic shapes — a new transport isn't required to wire it up. `docs/overlay.md` gained a "What belongs in the overlay vs. core" section: unlike skills/sub-agents/config, a transport is constructed in `main.ts` rather than discovered from the workspace, so adding one is a core PR, not overlay content.

### Changed

- `docs/channel-modes.md` cross-links the new transport doc and calls out its mode-mapping table as the permanent legacy-alias mapping (IRIS-58) — no content/schema change, the page already matched the IRIS-54 presets-over-flags implementation.
- Channel-mode dispatch rewritten as presets over flags, one pipeline in the engine (IRIS-54). The six named modes (`dm`/`admin`/`thread`/`interactive-thread`/`leads`/`passthrough`) were each re-implementing their own slice of routing across two duplicated code paths (Slack's `app_mention` handler and its `message` handler) — that duplication is exactly why PR #37 had to fix the same class of consistency bug six times. New `src/engine/dispatch-config.ts` expands each legacy mode name into three primitives (`container`: `chat` | `sessions` | `relay`) plus orthogonal flags (`trigger`: `mention` | `all-top-level` | `api-only`; `adminCommands`; `acceptBotMessages`; `replayMissed`) — see `docs/channel-modes.md`'s new "Under the hood" section for the full mapping. New `src/engine/dispatch.ts` is the single transport-agnostic `resolveDispatch()` decision function (filter → trigger check → container resolution → decision), expressed only against generic shapes, never Slack types. `slack.ts`'s two event handlers now normalize their Slack-specific event fields and call this one pipeline instead of branching on `channelMode === "..."` six ways in each handler; `getChannelMode`/`getPassthroughConfig`/`requiresMentionForTopLevel` are unchanged as public methods (thin wrappers over the resolved config) for API/backward compatibility. `channels.json`'s schema is unchanged — the six mode names remain the only supported, documented configuration surface; there is no raw `container`/`trigger`/flag syntax exposed to callers. No behavior change: the 42-test dispatch regression suite (IRIS-55) passes unmodified.
- `CONSTITUTION.md` and `MEMORY.md` moved from the repo root into `data/` (#60), matching where `data/README.md` already documented them as living. `bootstrap.sh` now symlinks `$IRIS_DIR/data/{CONSTITUTION,MEMORY}.md` from `$REPO_DIR/data/{CONSTITUTION,MEMORY}.md` instead of the repo root. Per-agent `agents/<name>/CONSTITUTION.md`/`MEMORY.md` and the runtime's `workspaceDir`-relative reads (`agent.ts`) are a separate, already-namespaced concept and are unaffected.
- The `last_prompt.jsonl` debug write no longer blocks message handling (#59). Previously every incoming message serialized the full system prompt + channel history (pretty-printed) and awaited the disk write before issuing the LLM call — a cost that grows with channel history and was measured as a noticeable share of pre-response latency in iris-cloud (irisworks/iris-cloud#70). The write is now deferred off the hot path (`setImmediate`) and fire-and-forget: failures log a warning instead of failing the run, and the file is written as compact JSON rather than pretty-printed — pipe it through `jq .` when inspecting it.
- CodeQL moved from GitHub's "default setup" to a checked-in `.github/workflows/codeql.yml`. Behavior is unchanged (same languages — actions, javascript-typescript, python — same triggers: PR, push to main, weekly schedule) but the config is now versioned and reviewable in the repo instead of only in repo settings. The weekly schedule is kept intentionally (it catches newly-added CodeQL query-pack rules matching against code no PR touched) — that's also the source of "Copilot Autofix" PRs like alert-autofix-N that arrive without an originating PR to review against; treat them as ordinary PRs (review + docs/changelog entries) same as any code change.
- `GET /secrets/:name` caller identity is now derived from *which token authenticated* the request, not from the self-reported `X-Iris-Caller` header (IRIS-120, follow-up to IRIS-111). Opt in per agent with `unique_api_token = true` on its `terraform/modules/agent` module block: the container then gets its own `IRIS_API_TOKEN` (module output `api_token`, overriding the shared `.env` token for that container); register the value as a new `token` field on the agent's `agents.json` entry so the API can match it — the agent's API calls are 401 until you do, so copy the token in as part of the same change. With the flag off (the default) nothing changes on apply: agents keep the shared `IRIS_API_TOKEN` and resolve as unrestricted `iris`, same as before — the allow-list only becomes a real security boundary (rather than hygiene/audit-trail) once each agent that needs it gets its own token. Note `agents.json` holds live bearer tokens once `token` fields are set: tight permissions, never commit it. The `get-secret` skill no longer sends `X-Iris-Caller` (the server never reads it).
- Bootstrap no longer installs Terraform, nginx, or certbot unconditionally. Terraform is installed only on the Key Vault (cloud-profile) path; nginx and certbot are installed only when a public domain (`IRIS_BASE_DOMAIN`) is configured — the zero-cloud quickstart (`--setup --no-keyvault`, no domain) now pulls in just Docker, Node, jq, and the GitHub CLI. As part of this, an install with a public domain but no Key Vault now also gets nginx installed with the base config written (previously the domain was noted but nginx was left unconfigured); DNS + NSG automation remains Azure-only.
- License changed from MIT to Apache License 2.0 (`LICENSE`, new `NOTICE` file, `package.json` license field, README/CONTRIBUTING mentions) (IRIS-109).

- Internal (IRIS-56): single isolated directory-move commit, no logic edits — the last structural change before the v1.0.0 tag. `src/engine/` now holds the transport-agnostic core (`index.ts`, formerly `engine.ts`; `agent.ts`, `api.ts`, `bridge.ts` — the internal `@agentname` HTTP bridge — `context.ts`, `events.ts`, `log.ts`, `sandbox.ts`, `secrets.ts`, `sessions.ts`, `store.ts`, `vm-manager.ts`, `tools/`). `src/transports/` now holds one directory per `ChannelTransport` implementation: `slack/` (`slack.ts`, `download.ts`), `telegram/` (`telegram.ts`, `telegram-claim.ts`), `bridge/` (`bridge-transport.ts`, formerly `transport/bridge.ts` — renamed off the bare `bridge.ts` basename to avoid colliding with `engine/bridge.ts`, an unrelated module), `web/` (`web.ts`, formerly `transport/web.ts`). `src/transport/types.ts` keeps its one shared-contract role that both `engine/` and `transports/*` import, with its own internal import updated to the new `engine/index.ts` path. No behavior change; import paths only.

- Internal: shared transport types moved to `src/transport/types.ts` — `ChannelInfo`, `UserInfo`, and `MessageContext` (rename of `SlackContext`, which stays as a compat re-export alongside `TelegramContext`). Contexts now carry a `transportId` (`"slack" | "telegram" | "bridge"`), and a `TransportPromptProfile` registry is in place for the upcoming prompt de-Slacking. The engine (`agent.ts`) no longer imports transport modules. No behavior change.
- Internal: main.ts is now pure wiring — transports constructed from env (Slack if tokens, Telegram if token, Bridge always), then API/bridge/events hookup. The events watcher and the internal API route by `transport.ownsChannel(channelId)` instead of inline `tg-*` checks. One behavior fix from the routing: API endpoints that post to a channel (e.g. `POST /sessions/open`) now reach the transport that owns the channel — a `tg-*` channel goes to Telegram even when Slack is connected (previously it was always sent to the preferred bot and failed). Session endpoints keep the old preference order (Slack, then Telegram, then Bridge).
- Internal: `ChannelTransport` interface finalized in `transport/types.ts` (start/stop, ownsChannel, getChannels/getUsers, postMessage/updateMessage, enqueueEvent, createContext, promptProfile). `SlackBot` and `TelegramBot` implement it; the context factories moved verbatim from main.ts into slack.ts/telegram.ts; the bridge-only stub bot is replaced by a real `BridgeTransport` (`transport/bridge.ts`). Adding a transport requires zero engine edits. No behavior change.
- Internal: the near-identical Slack and Telegram run/stop/compact/reset handlers in main.ts are unified into one engine (`src/engine.ts`, `createEngine`) owning the per-channel state map and run dispatch; the transport handlers are now thin adapters. One user-visible convergence: on Telegram, `/stop` now edits the "_Stopping..._" status message to "_Stopped_" (matching Slack) instead of posting a second message.
- The system prompt is now composed from the transport's `TransportPromptProfile` (identity line, formatting rules, channel/user directory, `[SILENT]`/attach notes, attachment tag name, message-split limit) instead of hardcoded Slack text. Slack prompts are byte-identical to before; bridge-only runs keep the Slack fragments. The `"Slack API error (…)"` log line is now `"Transport API error (…)"` — update any log grep that matched on it.

### Fixed

- Slack `compact` (and `stop`/`reset`) now work as bare text in an `admin`-mode channel, not just via an explicit `@iris` mention or in a DM ([#78](https://github.com/irisworks/iris-core/issues/78)). `resolveDispatch()` (`engine/dispatch.ts`) previously only intercepted admin-command text when `isMention || isDM` was true, so a plain `compact` typed into an admin channel fell through to the trigger-check stage, matched no branch (the channel's `trigger` is `mention`, not `all-top-level`), and was silently dropped — no compaction, no error, no response. Admin commands are now intercepted whenever the channel has `adminCommands` enabled, regardless of mention/DM, matching Telegram's unprefixed `/compact` which needs no such targeting either.

- Slack replies with rich formatting no longer vanish with a silent `msg_too_long` error ([#61](https://github.com/irisworks/iris-core/issues/61)). Slack enforces its message-length limits against the HTML-escaped text it stores (`&` → `&amp;`, `<` → `&lt;`, `>` → `&gt;`), so a reply heavy on code blocks or comparison operators could be rejected even when the raw string was under the 4,000-character split point — and the failure was log-only, leaving the user on the "Thinking..." placeholder forever. Three-layer fix in `slack.ts`: (1) message splitting and truncation now budget on the escaped length, so such replies split correctly up front; (2) if Slack still answers `msg_too_long`, already-posted thread chunks are removed and the reply is re-posted at half the chunk size (halving down to a 1,000-char floor); (3) if message delivery fails outright, the reply is attached as a file (`iris-reply.md`, threaded under the reply message) and the placeholder is replaced with a visible error notice — the user always receives the content or an explanation, never a stuck "Thinking...".

- Bridge HTTP error responses no longer echo internal error details (code scanning alert #5). A failed event-file write now returns a generic `Failed to write event.` (500) and a failed/timed-out wait for the sub-agent returns `Bridge request failed.` (504), instead of the raw exception message (which could include filesystem paths). Full details are still logged on the sub-agent side (`[bridge] Failed to write event file: …` / `[bridge] Request failed: …`); check the sub-agent's logs when diagnosing bridge errors.

- Credential broker follow-ups from PR #69 review, including a CodeQL "polynomial regular expression" alert on `iris-broker`'s Bearer-token parsing (`/^Bearer\s+(.+)$/i` — adjacent overlapping quantifiers, both `\s+` and `(.+)` match spaces), fixed by switching to the same bounded prefix-match-then-slice approach `api.ts`'s `resolveCaller` already used. Also: the injection gateway (`broker/gateway.ts`) now merges forwarded and injected request headers case-insensitively, so a caller can't get a second same-name-different-case header alongside an injected credential header reaching the upstream; the gateway and the internal API's `readBody` both cap request body size (10MB) instead of buffering unboundedly; the output-redaction backstop's tracked-secret-values set (`engine/redact.ts`) is now LRU-capped at 256 entries instead of growing for the life of the process; and `getSecretMeta`'s fail-open behavior on broker errors (relying on the broker's own independent `proxyOnly` re-check as the actual enforcement) is now documented in-line as a deliberate defense-in-depth choice, not the single point of enforcement. New test coverage: gateway header-case collision, gateway/API oversized-body rejection, invalid secret names on write, malformed JSON bodies, secret-drops without a writable backend, and drop-link TTL expiry.

- Internal API error responses no longer echo internal error details (code scanning alert #12). `PATCH /sessions/:id`, `POST /sessions/:id/message`, and the top-level request handler in `iris-runtime/src/api.ts` now return stable generic messages (`"session not found"` / `"session message failed"` / `"internal server error"`) instead of the raw exception message, which could include filesystem paths or other internals. Full details are still logged via `log.logWarning`; check `journalctl -u iris` when diagnosing API errors.

- Telegram channels now receive Telegram-specific system-prompt guidance — `**bold**`/`_italic_`/backtick code per the HTML converter, chat directory, plain-URL advice — instead of Slack mrkdwn rules that rendered as literal asterisks and broken `<url|text>` links. Non-image attachments are wrapped in `<telegram_attachments>` rather than `<slack_attachments>`.

- Slack channel-mode consistency pass:
  - `passthrough` channels now forward **every** message shape. Top-level channel messages without an `@iris` mention were silently dropped, and DMs on a passthrough-configured channel ID ran the LLM — both contradicting "forwarded to the endpoint, LLM never runs". Top-level forwarding honours `requireMentionForTopLevel`.
  - `@iris stop` / `compact` / `reset` in a passthrough channel are forwarded verbatim instead of being swallowed by the admin-command filter.
  - Wildcard entries in `channels.json` (e.g. `"D*"`) now resolve *all* settings — passthrough `url`/`payload`/`secretName`, `requireMentionForTopLevel`, and the leads missed-message replay — not just the mode. When multiple wildcards match, the longest prefix wins (previously whichever came first in the file).
  - `interactive-thread`: a top-level human message without a mention now opens a session unless `requireMentionForTopLevel` is set. The flag was previously unreachable dead code, so every interactive-thread channel behaved as mention-gated regardless of configuration.
  - Interrupted-run resume at startup no longer re-dispatches LLM runs in `thread` / `interactive-thread` / `passthrough` channels. Their channel logs never contain in-channel bot replies, so every conversation looked "interrupted" and each restart started a spurious top-level LLM run there.
  - Scheduled events targeting a `passthrough` channel are refused with a warning instead of running the LLM into the relay channel.
  - Leads dispatch is bounded to the same 5-message queue as every other dispatch path (overflow logs a warning; the message text remains in `log.jsonl`).
  - Slack envelopes are now acked exactly once on every handler exit, including handler errors — an exception mid-handler previously left the envelope unacked, so Slack redelivered it and the failure repeated.
  - `channels.json` entries with an unknown `mode` are skipped with a warning instead of half-applying (`requireMentionForTopLevel` used to take effect even when the mode string was invalid).
- Fixed workspace-root resolution for real Telegram and Slack channels by threading `workingDir` through runner creation and path helpers. This restores correct loading of custom model providers, memory, and skills for real conversation channels ([#34](https://github.com/irisworks/iris-core/pull/34) by @avinashsingh-ai)
- Bootstrap now sanitizes the Azure AI Foundry account name (full URLs or hostnames pasted from the portal are trimmed to the bare account name) and validates the generated endpoint URL — aborting on a malformed hostname and warning when it doesn't resolve in DNS. Previously a pasted hostname produced an unresolvable `…cognitiveservices.cognitiveservices…` endpoint and every LLM call failed with a generic connection error ([#35](https://github.com/irisworks/iris-core/pull/35) by @avinashsingh-ai)
- Telegram claim state is now scoped to the bot's identity (the `getMe()` id). Swapping `TELEGRAM_BOT_TOKEN` for a different bot automatically clears the stale claim and issues a fresh claim token, instead of reporting "already claimed from a previous run" and requiring `IRIS_TELEGRAM_FORCE_RECLAIM` or a manual state-file delete. Corrupt claim-state files and failed state writes now log warnings instead of being silently swallowed or throwing ([#36](https://github.com/irisworks/iris-core/pull/36) by @avinashsingh-ai)

### UPGRADING

- Telegram installs: the system prompt for Telegram channels changed (Telegram formatting/directory guidance, `<telegram_attachments>` tag). No configuration changes required, but the bot's message formatting on Telegram will improve/change mid-conversation after upgrade.
- `interactive-thread` channels that relied on top-level non-mention messages being ignored (the previous, unintended behaviour) must now set `"requireMentionForTopLevel": true` in `data/channels.json`.
- If overlapping wildcard patterns exist in `channels.json` (e.g. `"D*"` and `"DA*"`), the longest matching prefix now wins regardless of file order — review any installs that depended on entry order.

## [0.90.0] - 2026-07-03

Consolidation baseline: generic features upstreamed from install forks, plus repo
hygiene and security hardening for public launch. Last release on the flat `src/`
layout before the transport-interface refactor.

### Added

- LLM retry with exponential backoff on 429/timeout/transient errors — up to `IRIS_LLM_MAX_RETRIES` (default 3) attempts, jittered backoff via `IRIS_LLM_RETRY_BASE_MS` (default 2s), visible `_Retrying (n/3)..._` notices (#26, ported from 30signals/iris-core `ebe7f25`; fixes #13)
- Pre-run auto-compaction: estimated context above `IRIS_COMPACT_THRESHOLD` (default 0.6 of the model window) compacts toward `IRIS_COMPACT_TARGET` (default 0.1) before prompting, up to 3 passes; the post-run ≥70% check remains as backstop (#28)
- Configurable passthrough mode in `data/channels.json`: `payload` JSON template with `{{placeholders}}`, `secretName` resolved via the get-secret skill, `replyPrefix`; session routes for interactive-thread channels rebuilt from `sessions.json` on startup (#29)
- CI workflow (build + bridge-only smoke test) and `docs/RELEASING.md` (#23)

### Fixed

- Thinking blocks truncated at 2,900 chars and posted only to threads; safe Slack message limit lowered 40,000 → 30,000, overridable via `IRIS_SLACK_MAX_CHARS` (#27, ported from 30signals/iris-core `4f96613`)
- Per-attempt LLM timeout default lowered 300s → 90s (`IRIS_LLM_TIMEOUT_SECS`) — with retries, shorter attempts recover faster from hung calls (#26)

### Security

- Internal API (`api.ts`) and bridge server (`bridge.ts`) now bind `127.0.0.1` by default instead of `0.0.0.0`. Override with `IRIS_API_HOST` / `IRIS_BRIDGE_HOST` (#24)
- New optional `IRIS_API_TOKEN`: when set, all internal API endpoints except `GET /health` require `Authorization: Bearer <token>`. The runtime logs a warning when the API is exposed beyond loopback without a token (#24)

### Changed

- Terraform/Azure repositioned as an opt-in profile; default install path is any Linux machine with Docker and `/iris/.env`, zero cloud dependencies (#25)
- De-personalized CONSTITUTION.md and skill docs; fixed repo identity URLs; removed install-specific terraform example module (#23)

### UPGRADING

- Installs whose sub-agent Docker containers call the internal API via the Docker gateway (e.g. `http://172.18.0.1:3000`) must set `IRIS_API_HOST=0.0.0.0` (or the gateway IP) and should set `IRIS_API_TOKEN`, passing the token to sub-agents.
- If you relied on the 300s LLM timeout, set `IRIS_LLM_TIMEOUT_SECS=300`.

## [0.63.1] - 2026-03-27

### Fixed

- Fixed Mom compaction status handling to follow the unified `compaction_start` and `compaction_end` session events, keeping compaction notifications working after the event rename ([#2617](https://github.com/badlogic/pi-mono/issues/2617))

## [0.55.4] - 2026-03-02

### Fixed

- Fixed mom startup crash caused by settings API drift by using `SettingsManager` with workspace-backed storage ([#1444](https://github.com/badlogic/pi-mono/issues/1444))

## [0.42.5] - 2026-01-11

### Fixed

- Use coding-agent's SessionManager instead of custom MomSessionManager to fix API mismatch crash ([#595](https://github.com/badlogic/pi-mono/issues/595))

## [0.31.0] - 2026-01-02

### Breaking Changes

- `AgentTool` import moved from `@mariozechner/pi-ai` to `@mariozechner/pi-agent-core`
- `AppMessage` type renamed to `AgentMessage`
- `Attachment` type replaced with `ImageContent` for image handling
- `MomSessionManager.loadSession()` renamed to `buildSessionContex()`
- `MomSessionManager.createBranchedSessionFromEntries()` signature changed to `createBranchedSession(leafId)`
- `ProviderTransport` removed from Agent config, replaced with direct `getApiKey` callback
- `messageTransformer` renamed to `convertToLlm`
- `ANTHROPIC_API_KEY`/`ANTHROPIC_OAUTH_TOKEN` no longer checked at startup (deferred to first API call)

### Changed

- Session entries now include `id` and `parentId` fields for tree structure support
- Auth lookup now uses `AuthStorage` class instead of direct environment variable access
- Image attachments use `ImageContent` type with `data` field instead of `Attachment` with `content`
- `session.prompt()` now uses `images` option instead of `attachments`

### Added

- Support for OAuth login via coding agent's `/login` command (link `~/.pi/agent/auth.json` to `~/.pi/mom/auth.json`)

## [0.20.2] - 2025-12-13

### Fixed

- **Skill paths now use container paths**: Skill file paths in system prompt are translated to container paths (e.g., `/workspace/skills/...`) so mom can read them from inside Docker.

## [0.20.1] - 2025-12-13

### Added

- **Skills auto-discovery**: Mom now automatically discovers skills from `workspace/skills/` and `channel/skills/` directories. Skills are directories containing a `SKILL.md` file with `name` and `description` in YAML frontmatter. Available skills are listed in the system prompt with their descriptions. Mom reads the `SKILL.md` file before using a skill.

## [0.19.2] - 2025-12-12

### Added

- Events system: schedule wake-ups via JSON files in `workspace/events/`
  - Immediate events: trigger when file is created (for webhooks, external signals)
  - One-shot events: trigger at specific time (for reminders)
  - Periodic events: trigger on cron schedule (for recurring tasks)
- `SlackBot.enqueueEvent()` for queueing events (max 5 per channel)
- `[SILENT]` response marker: deletes status message, posts nothing to Slack (for periodic events with nothing to report)
- Events documentation in `docs/events.md`
- System prompt section explaining events to mom

## [0.18.8] - 2025-12-12

### Changed

- Timestamp prefix now includes timezone offset (`[YYYY-MM-DD HH:MM:SS+HH:MM]`)

## [0.18.7] - 2025-12-12

### Added

- Timestamp prefix on user messages (`[YYYY-MM-DD HH:MM:SS]`) so mom knows current date/time

### Fixed

- Sync deduplication now strips timestamp prefix before comparing

## [0.18.6] - 2025-12-12

### Fixed

- Duplicate message in context when message has attachments (sync from log didn't strip attachment section before comparing)
- Use `<slack_attachments>` delimiter for attachments in messages (easier to parse/strip)

## [0.18.5] - 2025-12-12

### Added

- `--download <channel-id>` flag to download a channel's full history including thread replies as plain text

### Fixed

- Error handling: when agent returns `stopReason: "error"`, main message is updated to "Sorry, something went wrong" and error details are posted to the thread

## [0.18.4] - 2025-12-11

### Fixed

- Attachment downloads now work correctly
  - SlackBot now receives store for processing file downloads
  - Files are downloaded in background and stored in `<channel>/attachments/`
  - Attachment paths passed to agent as absolute paths in execution environment
  - Backfill also downloads attachments from historical messages

## [0.18.3] - 2025-12-11

### Changed

- Complete rewrite of message handling architecture (#115)
  - Now uses `AgentSession` from coding-agent for session management
  - Brings auto-compaction, overflow handling, and proper prompt caching
  - `log.jsonl` is the source of truth for all channel messages
  - `context.jsonl` stores LLM context (messages sent to Claude, same format as coding-agent)
  - Sync mechanism ensures context.jsonl stays in sync with log.jsonl at run start
  - Session header written immediately on new session creation (not lazily)
  - Tool results preserved in context.jsonl for multi-turn continuity

- Backfill improvements
  - Only backfills channels that already have a `log.jsonl` file
  - Strips @mentions from backfilled messages (consistent with live messages)
  - Uses largest timestamp in log for efficient incremental backfill
  - Fetches DM channels in addition to public/private channels

- Message handling improvements
  - Channel chatter (messages without @mention) logged but doesn't trigger processing
  - Messages sent while mom is busy are logged and synced on next run
  - Pre-startup messages (replayed by Slack on reconnect) logged but not auto-processed
  - Stop command executes immediately (not queued), can interrupt running tasks
  - Channel @mentions no longer double-logged (was firing both app_mention and message events)

- Usage summary now includes context window usage
  - Shows current context tokens vs model's context window
  - Example: `Context: 4.2k / 200k (2.1%)`

### Fixed

- Slack API errors (msg_too_long) no longer crash the process
  - Added try/catch error handling to all Slack API calls in the message queue
  - Main channel messages truncated at 35K with note to ask for elaboration
  - Thread messages truncated at 20K
  - replaceMessage also truncated at 35K

- Private channel messages not being logged
  - Added `message.groups` to required bot events in README
  - Added `groups:history` and `groups:read` to required scopes in README

- Stop command now updates "Stopping..." to "Stopped" instead of posting two messages

### Added

- Port truncation logic from coding-agent: bash and read tools now use consistent 2000 lines OR 50KB limits with actionable notices

## [0.10.2] - 2025-11-27

### Breaking Changes

- Timestamps now use Slack format (seconds.microseconds) and messages are sorted by `ts` field
  - **Migration required**: Run `npx tsx scripts/migrate-timestamps.ts ./data` to fix existing logs
  - Without migration, message context will be incorrectly ordered

### Added

- Channel and user ID mappings in system prompt
  - Fetches all channels bot is member of and all workspace users at startup
  - Mom can now reference channels by name and mention users properly
- Skills documentation in system prompt
  - Explains custom CLI tools pattern with SKILL.md files
  - Encourages mom to create reusable tools for recurring tasks
- Debug output: writes `last_prompt.txt` to channel directory with full context
- Bash working directory info in system prompt (/ for Docker, cwd for host)
- Token-efficient log queries that filter out tool calls/results for summaries

### Changed

- Turn-based message context instead of raw line count (#68)
  - Groups consecutive bot messages (tool calls/results) as single turn
  - "50 turns" now means ~50 conversation exchanges, not 50 log lines
  - Prevents tool-heavy runs from pushing out conversation context
- Messages sorted by Slack timestamp before building context
  - Fixes out-of-order issues from async attachment downloads
  - Added monotonic counter for sub-millisecond ordering
- Condensed system prompt from ~5k to ~2.7k chars
  - More concise workspace layout (tree format)
  - Clearer log query examples (conversation-only vs full details)
  - Removed redundant guidelines section
- User prompt simplified: removed duplicate "Current message" (already in history)
- Tool status labels (`_→ label_`) no longer logged to jsonl
- Thread messages and thinking no longer double-logged

### Fixed

- Duplicate message logging: removed redundant log from app_mention handler
- Username obfuscation in thread messages to prevent unwanted pings
  - Handles @username, bare username, and <@USERID> formats
  - Escapes special regex characters in usernames

## [0.10.1] - 2025-11-27

### Changed

- Reduced tool verbosity in main Slack messages (#65)
  - During execution: show tool labels (with → prefix), thinking, and text
  - After completion: replace main message with only final assistant response
  - Full audit trail preserved in thread (tool details, thinking, text)
  - Added promise queue to ensure message updates execute in correct order

## [0.10.0] - 2025-11-27

### Added

- Working memory system with MEMORY.md files
  - Global workspace memory (`workspace/MEMORY.md`) shared across all channels
  - Channel-specific memory (`workspace/<channel>/MEMORY.md`) for per-channel context
  - Automatic memory loading into system prompt on each request
  - Mom can update memory files to remember project details, preferences, and context
- ISO 8601 date field in log.jsonl for easy date-based grepping
  - Format: `"date":"2025-11-26T10:44:00.123Z"`
  - Enables queries like: `grep '"date":"2025-11-26' log.jsonl`
- Centralized logging system (`src/log.ts`)
  - Structured, colored console output (green for user messages, yellow for mom activity, dim for details)
  - Consistent format: `[HH:MM:SS] [context] message`
  - Type-safe logging functions for all event types
- Usage tracking and cost reporting
  - Tracks tokens (input, output, cache read, cache write) and costs per run
  - Displays summary at end of each agent run in console and Slack thread
  - Example: `💰 Usage: 12,543 in + 847 out (5,234 cache read, 127 cache write) = $0.0234`
- Working indicator in Slack messages
  - Channel messages show "..." while mom is processing
  - Automatically removed when work completes
- Improved stop command behavior
  - Separate "Stopping..." message that updates to "Stopped" when abort completes
  - Original working message continues to show tool results (including abort errors)
  - Clean separation between status and results

### Changed

- Enhanced system prompt with clearer directory structure and path examples
- Improved memory file path documentation to prevent confusion
- Message history format now includes ISO 8601 date for better searchability
- System prompt now includes log.jsonl format documentation with grep examples
- System prompt now includes current date and time for date-aware operations
- Added efficient log query patterns using jq to prevent context overflow
- System prompt emphasizes limiting NUMBER of messages (10-50), not truncating message text
- Log queries now show full message text and attachments for better context
- Fixed jq patterns to handle null/empty attachments with `(.attachments // [])`
- Recent messages in system prompt now formatted as TSV (43% token savings vs raw JSONL)
- Enhanced security documentation with prompt injection risk warnings and mitigations
- **Moved recent messages from system prompt to user message** for better prompt caching
  - System prompt is now mostly static (only changes when memory files change)
  - Enables Anthropic's prompt caching to work effectively
  - Significantly reduces costs on subsequent requests
- Switched from Claude Opus 4.5 to Claude Sonnet 4.5 (~40% cost reduction)
- Tool result display now extracts actual text instead of showing JSON wrapper
- Slack thread messages now show cleaner tool call formatting with duration and label
- All console logging centralized and removed from scattered locations
- Agent run now returns `{ stopReason }` instead of throwing exceptions
  - Clean handling of "aborted", "error", "stop", "length", "toolUse" cases
  - No more error-based control flow

### Fixed

- jq query patterns now properly handle messages without attachments (no more errors on empty arrays)

## [0.9.4] - 2025-11-26

### Added

- Initial release of Mom Slack bot
- Slack integration with @mentions and DMs
- Docker sandbox mode for isolated execution
- Bash tool with full shell access
- Read, write, edit file tools
- Attach tool for sharing files in Slack
- Thread-based tool details (clean main messages, verbose details in threads)
- Single accumulated message per agent run
- Stop command (`@mom stop`) to abort running tasks
- Persistent workspace per channel with scratchpad directory
- Streaming console output for monitoring

---

*Empty version headings for 0.10.0–0.66.1 (inherited library version bumps with no
release notes) were removed on 2026-07-03; see git history for those diffs. From
0.90.0 on, every release must have changelog content — CI enforces changelog and
docs updates on behavior-changing PRs (docs-guard workflow).*
