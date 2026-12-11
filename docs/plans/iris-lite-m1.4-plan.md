# M1.4: Worker + IrisChannel/IrisWorkspace Durable Objects — plan

Ticket: IRIS-226. Blocked by M1.1 (done, PR #336 pending review). Blocks
M1.7, M1.8, M1.9, M1.10 and most of M2.

## What this ticket is

M1.1 built an empty shell: a Worker that answers 501, and two placeholder
classes, `IrisChannel` and `IrisWorkspace`, that do nothing. This ticket is
where that shell becomes real — the actual core of Iris Lite. Every later
feature (auth, secrets, sessions, the chat API, models) plugs into what
gets built here.

- **`IrisChannel`** — one Durable Object per conversation. Wraps Cloudflare's
  `PiHarness` so it can actually run an AI agent turn, with a SQLite-backed
  store so the conversation survives a redeploy or an eviction.
- **`IrisWorkspace`** — one Durable Object, shared by the whole app. For
  now it's an empty RPC surface; the session registry (M1.7), secrets
  (M1.6), and settings/schedules fill it in later.

Done when: a request creates a channel object, runs one agent turn with a
stub model, and the transcript survives an object eviction and a redeploy.

## Phase 1 — spike: findings

Deployed Cloudflare's own reference example (`cloudflare/agents`,
`examples/next/harnesses/pi`) to the test Cloudflare account, per the
ticket, before writing any real code.

- **It deploys cleanly.** The `PiAgent` Durable Object, the `AI` binding,
  and the `LOADER` (Worker Loader) binding all came up with no errors.
- **The `new_sqlite_classes` migration genuinely applies.** Checked past
  "deploy didn't crash": queried the Cloudflare API directly for the
  account's Durable Object namespaces. `pi-harness-example_PiAgent` shows
  `"use_sqlite": true`.
- **A real agent turn runs end-to-end.** Opened a WebSocket to the deployed
  Worker and sent a prompt. Got back a tool catalog, a live conversation
  view, the model's actual reasoning and reply, and token-usage accounting
  — all driven by `PiHarness` on the Durable Object's own SQLite storage.
  This went further than the ticket asked (it only asked to check the
  migration), but it's the strongest confirmation the harness mechanics
  hold up.
- **Versions that worked:** Pi packages resolved to `1.9.0` in this
  example's lockfile (it pins `~1.9.0`). Our own `iris-lite/package.json`
  (M1.1) pins the slightly newer `1.9.1` — both are inside the same
  accepted range; nothing to change.
- **`LOADER` and `BROWSER` bindings:** `LOADER` deployed and is actively
  used by the example's `exec` tool. `BROWSER` isn't referenced anywhere in
  this example — nothing to report.
- **One snag, not a blocker:** building the `agents` package from source
  ran out of memory on default Node heap settings on a small machine (under
  2 GB RAM); needed `NODE_OPTIONS="--max-old-space-size=3072"` to get
  through it. Worth remembering if M1.4's own build hits the same limit.
  Separately, one optional native dependency (`node-liblzma`, an unused
  compression feature) failed to compile because `pkg-config` isn't
  installed on this box — harmless, unrelated to anything we use.

**Conclusion:** the spike's core question — can `pi-durable`/`PiHarness`
genuinely run on a Cloudflare Durable Object with a working SQLite
migration — is yes, cleanly, with no patching needed to the harness
itself. The test deployment and its Durable Object were deleted from the
Cloudflare account after the spike; nothing was left running.

## Phase 2 — Worker skeleton + config

- `src/index.ts`'s `fetch(request, env, ctx)`: a plain path switch, no
  framework. Unknown paths return a JSON 404. Wrapped in a try/catch that
  returns a JSON error instead of crashing. No real routes yet — those
  come from M1.5 (auth), M1.8 (chat API), etc.
- A typed `Env` interface listing every binding and variable the app will
  ever need: `IRIS_CHANNEL`, `IRIS_WORKSPACE`, `AI`, `IRIS_API_TOKEN`,
  `TELEGRAM_BOT_TOKEN`, `IRIS_ENCRYPTION_KEY`, `IRIS_MODEL_PROVIDER`,
  `IRIS_MODEL_API_KEY`, `IRIS_MODEL`.
- `wrangler.jsonc`: both classes in `new_sqlite_classes`, `nodejs_compat`
  confirmed, the bindings from M1.1 kept.

## Phase 3 — `IrisChannel`: the real per-conversation object

- Extends `DurableObject`. Holds a `PiHarness`, wired up with
  `Lifecycle.install(this).use(this.harness)`.
- `harness: ({ storage, context, instrument }) => Harness.open(storage, instrument({ models, registry: irisRegistry() }), context)`.
- `defaults: { model, thinkingLevel }` — deliberately **no** `maxTurns` cap,
  matching core.
- The `registry` is created fresh inside the object, never at module scope.

Settled decisions, not up for debate:

- One `IrisChannel` per conversation, on Pi's root session (`harness.root()`,
  created on first use). Pi keeps the transcript/inbox/tasks in its own
  `pi_*` tables — not something Lite designs.
- `pi-durable` via `PiHarness`, not `pi-coding-agent` (that one needs Node
  things that crash in `workerd`, per the earlier spike referenced in the
  ticket).
- Pi gives retries and crash recovery for free: an alarm restarts a crashed
  object; tools marked `replay: "safe"` run again, others report
  "interrupted".
- A single alarm run is capped at 15 minutes — a model stream longer than
  that can be cut off. Documented, not engineered around.
- Pi 1.8+ store migration is one-way, so pins stay exact.

## Phase 4 — `IrisWorkspace` + stub model

- `IrisWorkspace extends DurableObject`, addressed as
  `env.IRIS_WORKSPACE.getByName("workspace")` — exactly one, shared.
  Empty RPC surface for now.
- A stub model with scripted answers, so a turn runs with no provider key.
  M1.9 plugs in real models.

Together these two make the ticket's acceptance criteria actually
testable: a request creates a channel, runs one turn with the stub model,
and the transcript survives an eviction and a redeploy.
