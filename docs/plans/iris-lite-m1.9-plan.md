# M1.9: Models (gateway lane, model fields, Workers AI, PUT /config/model) — plan

Ticket: IRIS-231. Blocked by M1.4, M1.6 (both merged). Plan: sections 12 and
13, decisions 1 and 18.

## Verified against the live test account (ticket step 1, done)

The ticket's own first step asked for two things to be checked against a
real, deployed test account before building anything. Both are now confirmed
- directly against the account, with a deliberately invalid key and a real
tool-calling request, not inferred from docs:

1. **AI Gateway genuinely forwards a provider key the Worker supplies.**
   Confirmed by sending a deliberately invalid Anthropic key through the
   gateway's Anthropic route and getting back Anthropic's own native
   `authentication_error` response, with Anthropic's own request id - proof
   the key reached the real provider, not a Cloudflare-shaped rejection.
2. **No key configured gives a clear, explicit error - never a silent
   Unified Billing charge.** Confirmed directly (error code 2049, an explicit
   message naming the model/provider and saying no credentials were
   supplied). This is exactly the shape `model_key_missing` (below) is built
   to match.
3. **Workers AI tool-calling genuinely works.** Confirmed directly against
   `@cf/openai/gpt-oss-120b` with a real tool-calling request, which returned
   a correct `tool_calls` response - this is the default Workers AI model
   constant below.
4. **No separate gateway auth needed from the Worker.** `cf-aig-authorization`
   only applies when hitting the gateway's public HTTPS endpoint directly
   (how the verification above was done, with `curl`). The Worker uses the
   `env.AI` *binding*, authenticated implicitly by the Workers Runtime, the
   same as D1/KV/R2 bindings - exactly as the architecture plan already said,
   no design change needed.
5. An AI Gateway named `iris-lite` already exists on the test account
   (created 2026-12-11) - ticket step 2 is already done.

So the mechanism below (a per-call `headers` override carrying the caller's
key through `createAI`'s provider-native path) is not a documented-but-untested
assumption - it is now confirmed, end to end, against a real account.

## What this ticket is

`IrisChannel` currently always uses the scripted stub model (`stub-model.ts`)
- M1.4's own comment says so: "Uses the scripted stub model for now... M1.9
swaps this for the real gateway/Workers AI wiring." This ticket does that
swap, while keeping the stub reachable for every existing test that depends
on it needing no configuration at all (M1.7's and M1.8's tests all construct
an `IrisChannel` with no model env vars set).

- Three selectable providers: `anthropic` (default), `openai`, `workers-ai`,
  via `IRIS_MODEL_PROVIDER`. `IRIS_MODEL_API_KEY` is required for the first
  two, ignored for the third. `IRIS_MODEL` optionally overrides each
  provider's default model id.
- No silent fallback: `anthropic`/`openai` with no key resolved (from either
  the env var or the encrypted secret - see below) fails the turn with a
  clear `model_key_missing` error, not a quiet switch to Workers AI or the
  stub.
- `PUT /config/model`: `{ provider, apiKey?, model? }`. `provider`/`model` go
  in `IrisWorkspace`'s plain `settings` table (already there, M2.1). The key
  goes through `SecretStore` (M1.6, already built) as `model-api-key` -
  never the plain table. A key set this way overrides the deploy-time env
  var; the active source (`env`, `api` or `missing`) is exposed for M2.6's
  later `/setup/status` to read.
- Workers AI path uses a tool-calling-capable model and says so in its first
  reply, since it is explicitly the limited option.

## How BYOK actually gets sent

`createAI`'s returned `ai()` function accepts a pi-ai `Model<Api>` object (not
just a Workers AI catalog id) and routes it "through AI Gateway with its
metadata intact" (`agents/models/pi-ai`'s own doc comment). Reading
`ModelOptions` (`agents/dist/transport-*.d.ts`) directly: per-call options
accept `headers?: Record<string, string>`, described as "Extra request
headers, merged last" - the one clearly-documented mechanism for attaching a
raw key to a specific request without going through pi-ai's own
credential-store/login machinery (which Iris Lite has no use for - there is
no interactive login, just an env var or an encrypted secret value already
resolved to a plain string).

This is proven two ways, not just documented: `test/live-models.test.ts`
provides a fake `Ai` binding (`env.AI`) whose `fetch` method captures its
arguments, and asserts the outgoing request to Cloudflare's provider-native
gateway path genuinely carries `x-api-key`/`anthropic-version` (Anthropic) or
`Authorization: Bearer ...` (OpenAI) with the configured key - traced through
`createAI`'s own compiled source (`gateway-providers-*.js`'s `native()`
handler calls `binding.fetch(".../ai-gateway/gateways/{id}/{provider}/{endpoint}", { headers: { ...request.headers, ... } })`,
confirming the per-call `headers` option really does reach that call). And,
per the section above, the far side of that call - the real gateway, with a
real (invalid, for the test) key - was independently confirmed to forward it
through to Anthropic. Both ends of the chain are now confirmed.

So: `anthropicProvider()`/`openaiProvider()` (from
`@earendil-works/pi-ai/providers/anthropic` and `/providers/openai` - not
re-exported from the package's top-level index, only as these subpaths) give
the model catalogs; picking a model by id from `getModels()` and calling
`ai(model, { headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } })`
(Anthropic) or `ai(model, { headers: { Authorization: \`Bearer ${key}\` } })`
(OpenAI) is the mechanism this ticket builds against. Default models, from
the actual installed catalogs (checked by running the provider factories
directly, not guessed): `claude-sonnet-5-5` (Anthropic), `gpt-5` (OpenAI).

## Sync construction vs. an async override - how it's actually wired

`new PiHarness({ defaults: { model }, ... })` needs `model` synchronously, at
`IrisChannel` construction. But `PUT /config/model`'s override lives in
`SecretStore`, and reading a secret is unavoidably async (WebCrypto decrypt).
Splitting the difference: `defaults.model` and the `models` registry are
resolved **synchronously from env config only** (`IRIS_MODEL_PROVIDER`/
`IRIS_MODEL_API_KEY`/`IRIS_MODEL`), exactly mirroring how `stubModels()`
worked before - no async read in the hot, every-request path. The workspace
override is applied once, in the background, right after `IrisChannel`
constructs (`#applyModelOverride()`, fire-and-forget, errors only logged -
never allowed to break the object): it reads the workspace's
`settings`/`model-api-key` secret over RPC and, if an override is stored,
mutates the same (live, not frozen) `Models` registry already passed to
`Harness.open` - so generation picks it up from here on, since `Models` is a
registry a host can update without reopening the Harness, not a frozen
snapshot - and calls `harness.root({ agent: { model } })` to seed a
not-yet-created root session with it. `root()` is a documented no-op once the
root session already exists, so this reliably applies to a conversation's
*first* open, but not to one already running when the override is set -
fixing that fully would mean re-reading storage on every single turn, real
ongoing overhead for something that changes rarely. Documented here as a
deliberate scoping choice, not a bug.

## The stub's escape hatch

`IRIS_MODEL_PROVIDER` recognizes a fourth, undocumented value: `"stub"`.
Nothing in the ticket calls for it; it exists purely so `IrisChannel`'s
existing callers (none of M1.7's or M1.8's tests, nor the real Miniflare
workerd tests, set any model env var) keep working unchanged. Real deploys
never set this - the deploy template's `.dev.vars.example` only ever
documents `anthropic`/`openai`/`workers-ai`. Confirmed via the full existing
test suite (`npm test` and `test/workerd`'s real Miniflare tests) passing
unchanged after this ticket's `IrisChannel` wiring change.

## Phases

1. **Plan doc** (this file).
2. **Model selection module** (`src/live-models.ts`): resolves provider/model
   from env + workspace settings/secret, branches to
   anthropic/openai/workers-ai/stub, hard-fails `model_key_missing` when a
   key is needed and absent. Tested in plain Node (no live API calls) -
   every branch, every precedence case, the error path.
3. **`IrisChannel` wiring**: swap `#stub` for the new selection, resolved
   async (needs a possible `SecretStore` read via RPC) before the harness
   opens. Full existing test suite re-run, confirmed unchanged.
4. **`PUT /config/model`**: the route, settings+secret writes, active-source
   reporting.
5. **Workers AI tool-calling model + the limited-option prompt note**, via a
   new `iris` extension section, present only when the active provider is
   `workers-ai`.
6. **Docs/CHANGELOG**, with the live-account gap called out plainly, not
   buried.
