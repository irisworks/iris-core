# M1.5: Bearer auth, GET /health, error shape — plan

Ticket: IRIS-227. Blocked by M1.1 (in practice, by M1.4's `router.ts`/`env.ts`,
since M1.4 split the fetch handler out of the M1.1 skeleton). Blocks M1.8,
M1.10, M2.5, M2.6, M2.9. Plan: sections 8 and 17, decision 17.

## What this ticket is

`iris-lite`'s Worker is live on the public internet, and right now (`router.ts`
from M1.4) it has no auth at all: the route switch is still empty, but nothing
stops an anonymous caller from reaching whatever lands there next. Before any
real routes exist (M1.8 sessions API, M2.5 Telegram, M2.6 secrets, M2.9
config), this ticket builds:

- A single bearer-token gate in front of every route except `GET /health` and
  `POST /telegram/webhook` (the latter gets its own secret-header check in
  M2.5 - this ticket just carves out the exemption so M2.5 doesn't have to
  touch the gate).
- A fail-safe default: if `IRIS_API_TOKEN` is never set, everything except
  `/health` answers 503, not silently open.
- One shared JSON error shape every future route uses, with a request id for
  tracing.
- Constant-time token comparison - no `===`, which leaks timing information
  proportional to how many leading characters match.

Done when: missing token, wrong token, right token, no token configured, and
`/health` staying open are all covered by tests, and none of it uses a
length-leaking compare.

## Mirroring core's `secretMatches`, not depending on `iris-runtime`

`iris-runtime/src/engine/api-helpers.ts` already has a workerd-safe,
dependency-free constant-time comparator: pads both sides to a fixed buffer,
then `node:crypto`'s `timingSafeEqual`. Its own doc comment says it exists
*"so Iris Lite can use them through `@irisworks/iris-runtime/api-helpers`"* -
it's already an exported subpath, and `node:crypto`/`node:buffer` are
confirmed workerd-safe under `nodejs_compat` (the architecture plan's
appendix says so, and M1.3's own CI already runs a workerd-import test over
this exact subpath).

**Correction, found while actually building phase 3:** adding
`@irisworks/iris-runtime` as a dependency was the original plan, but
installing it pulls in the package's *full* dependency tree regardless of
which subpath is imported - npm has no way to install only what one subpath
needs. `iris-runtime` depends on `@earendil-works/pi-coding-agent`, which
brought in four critically vulnerable, Node-only transitive packages
(`cross-spawn`, `undici`, `ws` - 157 packages, none of them ever executed by
the Worker, but still sitting in `node_modules` and flagged by `npm audit`).
Not worth it for one ~15-line helper. `src/secret-matches.ts` mirrors core's
function instead - same algorithm, same behavior, zero new dependencies.

The ticket's own wording suggests hashing both values with SHA-256 before
comparing. Core's actual `secretMatches` deliberately does *not* hash - its
comment explains hashing trips password-strength scanners and buys nothing
here, since the pad-to-fixed-size approach already gets `timingSafeEqual`
equal-length inputs without ever persisting or indexing a digest. Following
core's actual code, not the ticket's literal suggestion, since mirroring
core's helper verbatim is clearly the intended design.

`resolveCaller` (core's per-agent-token registry lookup) is not reused: Lite
has exactly one shared token in v1, no per-user auth - that decision is
already locked in the architecture plan (section 12). A registry lookup
would be unused complexity.

## Phase 2: the shared error shape

- `src/errors.ts`: `errorResponse(status, code, message, requestId)` builds
  `{ error: { code, message }, requestId }` and sets the `X-Iris-Request-Id`
  response header. `requestId(request)` reads `X-Iris-Request-Id` from the
  incoming request if the caller sent it, otherwise `crypto.randomUUID()`
  (native in workerd, no polyfill needed).
- Unwired on its own - no route calls it yet, so this phase has no
  observable behavior change. Docs/changelog land with phase 3, once the
  error shape is actually live.

## Phase 3: the auth gate, wired in

- `src/auth.ts`: `authorize(request, env)` - the gate itself.
  1. Path is `/health` - always let through; the handler itself reports
     `configured: <is IRIS_API_TOKEN set>`.
  2. Path is `/telegram/webhook` - let through now, bearer-exempt, even
     though the real handler and its own secret-header check don't land
     until M2.5.
  3. `IRIS_API_TOKEN` unset - 503, `not_configured`.
  4. Otherwise require `Authorization: Bearer <token>`; missing, malformed,
     or `secretMatches` mismatch - 401, `unauthorized`.
  5. Match - fall through to the route switch.
- `router.ts`: calls `authorize()` as the first thing `fetch()` does. Adds
  the first real route, `GET /health` - 200 always, `{ ok: true, configured }`.
  Its own 404/500 fallbacks now use the shared error shape too, for
  consistency across the whole API.
- Tests cover every acceptance criterion: missing token, wrong token (both
  same-length and different-length, so there's no length-based
  short-circuit to find), right token, `IRIS_API_TOKEN` unset (503 on a
  protected route, 200 with `configured: false` on `/health`), `/health`
  open regardless of token state, `/telegram/webhook` passes the gate
  without a token.
- `CHANGELOG.md` and `docs/iris-lite.md` updated in this PR - this is where
  the behavior actually goes live.
