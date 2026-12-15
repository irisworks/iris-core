# M1.9: Models (gateway lane, model fields, Workers AI, PUT /config/model) — plan

Ticket: IRIS-231. Blocked by M1.4, M1.6 (both merged). Plan: sections 12 and
13, decisions 1 and 18.

## Unverified - needs a live Cloudflare account (read this first)

The ticket's own first step asks for two things to be checked against a real,
deployed test account before building anything: whether AI Gateway forwards a
provider key the Worker supplies (keeping its logs, caching and spend limits,
or silently falling through to Unified Billing with no key), and whether a
tool-calling turn actually works on Workers AI. **Neither was checked.** This
environment has no Cloudflare credentials at all (`wrangler whoami` reports
not authenticated), so there was no account to check them against.

This is not a new risk this ticket invented - the architecture plan's own
section 13 already says, in its own words, "Unverified: forwarding of a
Worker-supplied key." What follows is built against that documented
assumption, not a confirmed fact:

- **Assumed:** passing the real API key as a per-call header override
  (`ai(model, { headers: { ... } })` - see "How BYOK actually gets sent"
  below) reaches the upstream provider through AI Gateway's provider-native
  path, and the gateway's own logging/caching/spend-limit behavior still
  applies on top.
- **If this turns out wrong** (the gateway strips unrecognized headers, or
  only forwards a key it already has stored under a `byokAlias`, or request
  auth has to be set up some other way): the fix is isolated to `src/live-models.ts`'s
  `anthropicModel`/`openaiModel` functions - everything else (the field
  wiring, `PUT /config/model`, the hard-fail-without-a-key behavior) is
  unaffected, since none of it depends on which specific mechanism carries
  the key to the provider.
- **Workers AI tool-calling**: built against the three model ids the ticket
  itself names as already confirmed on the test account
  (`@cf/openai/gpt-oss-120b`, `@cf/meta/llama-3.3-70b-instruct-fp8-fast`,
  `@cf/zai-org/glm-5.3`) - picked `@cf/meta/llama-3.3-70b-instruct-fp8-fast`
  as the default. Whether a real tool-calling turn against it actually
  produces a correct tool call was not exercised; only that `createAI`'s
  typed API accepts a Workers AI model id and that pi-ai's own request
  construction for Workers AI ids is unaffected by anything this ticket adds.
- **AI Gateway itself was not created** for the test account (ticket step 2)
  - no account access to create one in. Whoever has account access needs to:
  create a gateway (or let one auto-create under `id: "default"` on first
  use, since `createAI`'s `gateway.id` defaults to `"default"`), confirm the
  `AI` binding in `wrangler.jsonc` routes through it, and - if BYOK-via-header
  turns out not to work - store the key in the gateway itself under the
  `default` alias instead, per the plan's documented fallback.

Everything below this point is what was actually built and tested (without a
live account) - the field wiring, the settings/secrets precedence, the
hard-fail behavior, and the fact that nothing regressed in the existing test
suite.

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

This is more than a documentation-only claim: `test/live-models.test.ts`
provides a fake `Ai` binding (`env.AI`) whose `fetch` method captures its
arguments, and asserts the real outgoing request to Cloudflare's
provider-native gateway path genuinely carries `x-api-key`/`anthropic-version`
(Anthropic) or `Authorization: Bearer ...` (OpenAI) with the configured key -
traced through `createAI`'s own compiled source
(`gateway-providers-*.js`'s `native()` handler calls
`binding.fetch(".../ai-gateway/gateways/{id}/{provider}/{endpoint}", { headers: { ...request.headers, ... } })`,
confirming the per-call `headers` option really does reach that call). So the
mechanism on Iris Lite's side is proven correct, not just typed-and-hoped.
What remains genuinely unverified is only what happens on the *other* side of
that `binding.fetch` call once AI Gateway receives it - whether it forwards
those headers through to the real Anthropic/OpenAI endpoint as-is, or does
something else with them (strips them, requires a pre-stored `byokAlias` key
instead, etc.) - which needs a live gateway to observe.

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
override is applied once, asynchronously, from `IrisChannel`'s own
`onStart()` (the same per-object startup hook the original Cloudflare
reference app used for its own one-time setup) - it checks the workspace's
`settings`/`model-api-key` secret and, if an override is stored, calls
`session.setModel()` on the root session. Since this runs once per object
(each time the object starts fresh after an eviction, not per message), an
override set through the API takes effect on a conversation's *next* open,
not provably mid-turn on an object that is already warm - documented here as
a known, deliberate scoping choice, not a bug: re-reading storage on every
single turn just to check for an override would be real, ongoing overhead for
something that changes rarely.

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
