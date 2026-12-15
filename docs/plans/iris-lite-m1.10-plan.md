# M1.10: Integration test harness and sessions API tests — plan

Ticket: IRIS-232. Blocked by M1.4, M1.5 (both long since merged). One shared
way to test the Worker and both Durable Objects, so every later feature (M1
and M2) can add tests from the first PR.

## What this ticket is

M1.6 through M1.9 each built their own one-off Miniflare script in
`iris-lite/test/workerd/` - four separate files (`run-secrets.mjs`,
`run-sessions.mjs`, `run-reset-isolation.mjs`, `run-messages.mjs`), each
manually calling `esbuild.build()` to bundle the Worker, each manually
constructing a `new Miniflare({...})` instance, each using `console.log("ok:
...")` plus `node:assert` instead of real per-assertion test reporting. That
worked, but it does not scale as "one shared way" - every future ticket
would keep copy-pasting the same boilerplate, and "every later feature can
add tests from the first PR" only holds if adding one is actually cheap.

This ticket replaces the four scripts with: one shared harness module
(`test/workerd/harness.ts`), the four scenarios ported to real vitest test
files, the named helpers the ticket asks for, two new tests proving a
transcript survives a simulated eviction and a simulated redeploy, and
contract tests for the sessions API shape.

## A correction, found while actually building this

The ticket offers a choice - `@cloudflare/vitest-pool-workers` *or*
Miniflare - and the obvious first move is the official, maintained one.
Tried it: `@cloudflare/vitest-pool-workers@0.23.0` (the only version on npm)
requires `vitest ^4.1.0` as a peer dependency. `iris-lite` is on
`vitest ^5.1.2`. A real `npm install --dry-run` confirms this is a hard
`ERESOLVE` conflict, not a minor version mismatch to paper over with
`--legacy-peer-deps` - no version of `vitest-pool-workers` on npm supports
vitest 5 yet (checked every version's `peerDependencies.vitest`, all `^4.1.0`).

Downgrading the whole package to vitest 4 to use the official pool would
touch every one of the 213 existing plain-Node tests across six already-
shipped tickets, for a test-infrastructure ticket that doesn't need to
carry that risk. Used Miniflare directly instead - the ticket's own stated
alternative - but built it properly this time: one shared `harness.ts`
module, real `describe`/`it` test files with real per-assertion reporting,
not four independent copy-pasted bootstraps. This gets the actual thing the
ticket wants ("every later feature can add tests from the first PR") without
the downgrade risk.

## A second correction: Miniflare stays isolated, same as before

First pass added `esbuild`/`miniflare` straight to `iris-lite/package.json`'s
own `devDependencies`, reasoning that "an official devDependency shouldn't
need isolating." Running `npm install` then showed **8 vulnerabilities become
10** - Miniflare's own `ws` dependency, not deduped with the copy already in
the tree. That's a real regression, and it goes directly against the reason
M1.6's `test/workerd/package.json` was isolated with its own lockfile in the
first place ("so Miniflare stays out of the main dependencies and lockfile").

Reverted: `esbuild`/`miniflare` live only in `test/workerd/package.json`'s own
isolated install, same as before. The actual upgrade here isn't "no longer
isolated" - it's "real vitest tests instead of raw scripts," and that upgrade
doesn't require giving up the isolation. `test/workerd/` now has its own
`vitest.config.ts` and runs `vitest run` via its own `npm test`, inside its
own lockfile; the main package's `vitest.config.ts`/`tsconfig.json` explicitly
exclude it, so the two installs never see each other. The CI step
(`working-directory: iris-lite/test/workerd`, `npm ci && npm test`) didn't
need to change at all - only its name, to reflect the broader scope.

One honest limitation worth stating plainly: `test/workerd/`'s own files
import from `../../src/*` for types, but there is no `tsc --noEmit` step for
this directory - type-checking those imports would need the main package's
full dependency tree (`agents`, `pi-durable`, etc.) installed here too, which
defeats the isolation. The old scripts had the same gap (plain `.mjs`, no
types at all); this is not a regression, just not something this ticket
fixes either. Vitest's own execution (via esbuild's transform) still catches
real syntax/runtime problems when the tests actually run.

## The shared harness (`test/workerd/harness.ts`)

- `createHarness(options?)` - bundles the real `src/index.ts` once (cached;
  `freshBuild: true` forces a rebuild), boots a real Miniflare instance with
  the real `IRIS_CHANNEL`/`IRIS_WORKSPACE` Durable Objects (`useSQLite`),
  `durableObjectsPersist` pointed at a directory (fresh temp dir by default,
  or a given one to reuse storage), and default bindings
  (`IRIS_API_TOKEN`, `IRIS_MODEL_PROVIDER: "stub"`, a fresh
  `IRIS_ENCRYPTION_KEY`) - `options.bindings` overrides any of them.
- `callRoute(path, init)` - raw fetch, bearer token set automatically.
- `createSession()`, `sendMessage(id, text, options?)` (sync by default,
  `{ wait: false }` for async), `readHistory(id)` - the named helpers the
  ticket asks for, built on `callRoute`.
- `stub(binding, name)` - a Durable Object stub by binding and name, for RPC
  methods with no HTTP route yet (secrets has none until M2.6/M2.9).
- `simulateEviction(harness)` - disposes the Miniflare instance and
  recreates it pointed at the *same* persist directory: the real thing an
  idle object's eviction and later wake does.
- `simulateRedeploy(harness)` - the same storage-survives mechanism, but
  also rebuilds the Worker bundle fresh: a redeploy ships new code against
  the same data, where an eviction is the same code waking back up.
- **A real bug caught while building this**: `simulateEviction`/
  `simulateRedeploy` originally generated a *fresh* `IRIS_ENCRYPTION_KEY`
  each time, same as a brand-new harness - which would make every secret
  encrypted before the "eviction" permanently undecryptable after it, for no
  reason a real eviction or redeploy would ever cause (the env var doesn't
  change). Fixed by having every harness expose the exact bindings it was
  built with, and having eviction/redeploy carry them forward unchanged.
  Caught by actually writing the redeploy-survives-a-secret test, not by
  inspection - worth noting since it's the kind of bug that's invisible
  until something actually calls the two functions back to back.

## The StubModel (ticket item 2)

`live-models.ts`'s existing `IRIS_MODEL_PROVIDER === "stub"` escape hatch
(added during M1.9, routing to `stub-model.ts`'s scripted model) already *is*
this - `createHarness()` sets it by default, so every integration test gets
a scripted answer with no provider key.

"Scripted tool calls" specifically are tested at the plain-Node level, not
through this Miniflare harness - deliberately, not as a gap. Tool-call
handling (what happens when the model calls a tool, how the registry/
extension wires it up) is ordinary TypeScript, not something that behaves
differently inside a real Durable Object; `iris-extension.test.ts`'s existing
`scripted()` helper (built on `fauxProvider()`/`fauxToolCall()`) already
proves this at the level where it's actually interesting, in milliseconds,
with no esbuild/Miniflare bootstrap needed. The Miniflare-level harness's job
is proving the things that *do* behave differently in real workerd (SQLite
persistence, cross-object RPC, eviction/redeploy) - a scripted answer through
the real deployed path (which it does prove, in `messages.test.ts` and
`contract.test.ts`) is the right-sized claim for this layer.

## Porting the four existing scenarios (old script → new test, nothing dropped)

| Old script | New test file | What it still proves |
|---|---|---|
| `run-secrets.mjs` | `secrets.test.ts` | A secret round-trips through `SecretStore` via a real `IrisWorkspace`; `list()` never leaks the value/iv/ciphertext. |
| `run-sessions.mjs` | `sessions.test.ts` | Create/attach/delete round-trips through real Durable Objects; a real cross-object RPC call and `ctx.storage.deleteAll()` complete cleanly. |
| `run-reset-isolation.mjs` | `reset-isolation.test.ts` | Pi's `reset()` genuinely stops a pre-reset fact from reaching later turns - ported to drive this over the real HTTP message/history routes (which didn't exist yet when the spike was first written), not direct RPC. |
| `run-messages.mjs` | `messages.test.ts` | Sync message, idempotent retry, async + poll, the SSE stream, history mapping, reset, inject-turn, stop - split into one `it()` per scenario instead of one long script, so a single failure says exactly which part broke. |

## New: `eviction.test.ts` and `contract.test.ts`

- `eviction.test.ts` - the ticket's own acceptance criterion ("a test proves
  the transcript survives a simulated eviction"), plus a redeploy variant
  that also checks an encrypted secret survives (the bug described above,
  caught by writing exactly this test).
- `contract.test.ts` imports `checkSessionsContract()` from `contract.ts`: a
  plain function taking only a `callRoute`-shaped function, asserting status
  codes, the shared error shape (`{ error: { code, message }, requestId }`),
  and the request id echo (body and header) across create/get/patch/list/
  delete. Written against no Lite-specific internals on purpose, per the
  ticket's "keep them in a form that can later run against core too" - when
  that day comes, the same `checkSessionsContract` runs again against
  whatever `callRoute`-shaped wrapper core's own server needs.

## Docs/CHANGELOG

This ticket changes no user-facing behavior - it is test infrastructure.
Labeled `docs-not-needed`/`changelog-not-needed` on the final PR.
