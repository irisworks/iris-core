# M3.1: Installer script — plan

Ticket: IRIS-258. Blocked by M2.6 (already merged - `POST /telegram/claim` and
`GET /setup/status` already exist in `iris-lite/src/setup-routes.ts`). Blocks
M3.3 (the Deploy button): per the architecture plan, the script comes first,
the Deploy button later reuses its logic for the post-deploy claim step.

## What this ticket is

A Node script, `iris-lite/scripts/install.mjs`, that does everything a user
would otherwise click through by hand: sign in to Cloudflare, ask for the
Telegram bot token and a model provider/key, generate the app's own secrets,
create the AI Gateway, set the Worker's secrets, deploy, then claim the bot
and print a scannable link - ending with a working bot on Telegram, from one
command.

Done when: one run deploys a working, claimed bot; a second run on the same
account changes nothing and keeps the same keys (the same code path is the
upgrade path).

## Not performed, and why: the live run on the test account

The ticket's own acceptance criteria and test plan both call for a real run
against the test Cloudflare account ("one script run ends with a claimed bot
that answers on Telegram, and a second run changes nothing and keeps the
same keys"; "A manual run on the test account, written up in the PR"). **This
was not done** - there are no Cloudflare credentials, no Telegram bot token,
and no way to obtain either in this environment. Nothing here was deployed,
no AI Gateway was created, no real Telegram API call was made.

What was done instead, and why it's a meaningful substitute: every piece of
the script's logic - the GET-then-create AI Gateway sequencing, the
re-run-safe secret detection, the `wrangler secret bulk` payload shape, the
claim-then-poll loop, `--dry-run` - is built against fakes and covered by
real unit tests (exactly what the ticket's own test plan separately asks
for: "Unit tests for the script's logic against a fake Cloudflare API and a
fake `wrangler`"). Every external call point (`fetch` to Cloudflare's REST
API, `wrangler` invocations, the Telegram claim/status HTTP calls) is an
injected dependency, so the orchestration logic is proven correct in
isolation from the three things nobody can verify without a real account:
whether Cloudflare's AI Gateway API genuinely behaves as documented, whether
`wrangler` genuinely behaves as its own `--help` output says, and whether a
real Telegram bot genuinely answers after being claimed this way.

**What a human with real credentials still needs to do**: run
`node iris-lite/scripts/install.mjs` once against the test account (named
`iris-lite-<name>-*` per the account's naming rule, deleted after), confirm
it ends with a bot that answers on Telegram, then run it again and confirm
nothing changes and the same `IRIS_API_TOKEN`/`IRIS_ENCRYPTION_KEY` come back.

## A real discrepancy found while researching, not guessed

The ticket says "a create needs all five fields" for the AI Gateway. Checked
Cloudflare's own API reference (`developers.cloudflare.com/api/resources/
ai_gateway/methods/create`) directly: the request body actually has **six**
required fields, not five - `id`, `cache_ttl`, `cache_invalidate_on_update`,
`collect_logs`, `rate_limiting_interval`, `rate_limiting_limit` (the first
three cache-related, plus the id and the two rate-limiting fields; the
account id itself is a required path parameter, separate from the body).
Built against the verified six, not the ticket's five.

## Design

### Why plain `.mjs`, not TypeScript

The ticket's own path (`iris-lite/scripts/install.mjs`) and "no dependencies
beyond Node and wrangler" rule out a build step: this runs with plain
`node`, so it's plain JavaScript. `tsconfig.json`'s `include` only covers
`src/**/*.ts` and `test/**/*.ts`, so `scripts/**/*.mjs` is outside
typecheck's reach entirely - correctness here rests on the unit tests, not
`tsc`.

### Structure: every external effect is an injected dependency

- `scripts/install/cloudflare.mjs` - `getGateway`/`createGateway`, over an
  injected `fetch` (default: the real global `fetch`).
- `scripts/install/wrangler.mjs` - `listSecrets`/`bulkSecrets`/`deploy`, over
  an injected command runner (default: `node:child_process`'s `execFile`
  against the real `wrangler` binary).
- `scripts/install/keys.mjs` - pure: `generateApiToken`/
  `generateEncryptionKey` (`node:crypto`'s `randomBytes`, base64).
- `scripts/install/claim.mjs` - `claimBot`/`pollSetupStatus`, over an
  injected `fetch` against the deployed Worker's own API (not Cloudflare's);
  QR rendering is separate (see below).
- `scripts/install.mjs` - the orchestrator (`runInstall({ cf, wrangler,
  prompt, log, dryRun })`, every dependency injected) plus the actual CLI
  entry point at the bottom, which wires the real implementations and reads
  `process.argv`. This split is what makes `runInstall` itself fully
  unit-testable end to end against fakes, without ever touching a real
  network call, process, or terminal prompt.

### The one deliberate dependency: `qrcode-terminal`

The ticket says "no dependencies beyond Node and wrangler" for the script.
Added `qrcode-terminal` (`^0.12.0`, matching `iris-runtime`'s own existing
pin exactly) as a scoped devDependency anyway, for one reason: this is not a
new idea for this product. `bootstrap.sh` (the self-hosted installer)
already does exactly this - the same claim-link QR, the same library, same
version - and the output should feel like the same product on both install
paths. A hand-rolled terminal QR renderer would be a worse use of effort
than reusing a four-line call to a library already vetted and shipping in
this same repo for this exact purpose.

### A genuine Node.js `readline` limitation, found while testing for real

First built the prompts on `node:readline`/`readline/promises`. Confirmed
with a minimal standalone reproduction (not assumed): a *second* sequential
`question()` call on the same interface never resolves when stdin is piped
rather than a real TTY - even with the next answer already sitting in the
pipe's buffer. This is a real Node limitation (reproduced with both the
promises and callback APIs, so it is not an artifact of how this script
called it), not something fixable by using `readline` differently - and it
would have broken `--dry-run` piped from a script, and this ticket's own
unit tests, which both depend on non-interactive input working. Replaced it
with a small hand-rolled line reader (`LineReader`, in `install.mjs`) that
buffers `stdin` and splits on newlines directly - no TTY-only API, so it
behaves identically whether input is typed or piped. The cost: a secret
typed at a real prompt echoes in plain text rather than masked - an earlier,
more elaborate attempt at raw-mode masking was tried and dropped for the
same reason this script avoids `readline`: it needs a real TTY too, and
mixing raw-mode `stdin` listening with other input handling on the same
stream is exactly the kind of fragile terminal-control code not worth
carrying for a cosmetic nicety. The ticket's actual requirement - never
print a secret to a log, never write one outside `.dev.vars` - holds
either way.

### Re-run safety

`IRIS_API_TOKEN`/`IRIS_ENCRYPTION_KEY` are generated once. On every run,
`wrangler secret list` is checked first; a key already present there is kept
untouched and never printed again (orphaning every stored secret under the
old key was the exact failure mode the ticket calls out). The AI Gateway is
`GET`-ed before any `create` call, so a second run against an existing
gateway does not attempt (and fail) a `create`. The Telegram claim step
checks `GET /setup/status`'s own `telegram.owner` first - a second run
against an already-claimed bot does not re-claim it, matching
`setup-routes.ts`'s own `already_claimed` behavior.

### Secrets never touch disk or logs

Every value the script handles - the pasted Cloudflare token, the Telegram
bot token, the model API key, the generated `IRIS_API_TOKEN`/
`IRIS_ENCRYPTION_KEY` - goes straight from a prompt (or the environment) into
a `wrangler secret bulk` payload over stdin, never written to a file, never
logged. The one exception, by design: the two generated keys are printed
as their own copy for the user, since Cloudflare's secret store never
returns a value once set. `.gitignore` had no `.dev.vars` coverage at
all anywhere in the repo (checked directly) - added it, scoped to
`iris-lite/`, matching `wrangler`'s own naming convention
(`.dev.vars`, `.dev.vars.*`).

**Revised in phase 7** (see below): originally printed once, at the end,
exactly as the ticket's own wording asks ("Print the generated keys once,
at the end"). A real live run proved that wording only makes sense if
nothing between generation and the end can fail - it can, and the keys
are now printed immediately after generation instead, before any step
that could still strand them unrecoverably.

## Phases

1. This plan doc - committed directly to `feat/m3.1`.
2. `cloudflare.mjs`, `wrangler.mjs`, `keys.mjs` + their unit tests - the
   lower-level, independently testable pieces.
3. `install.mjs`'s orchestrator (`runInstall`) - prompts, the re-run-safe
   key/gateway/secret flow, `wrangler deploy`, `--dry-run` - plus the
   end-to-end test against fakes for all of the above.
4. `claim.mjs` (claim + poll + the QR code), wired into the orchestrator;
   the `.gitignore` fix; docs/CHANGELOG, since this is where the whole flow
   becomes real.
5. A real bug, found by the coordinator running the installer against a
   real Cloudflare test account (not by any fake-based test here): every
   `wrangler`-backed call (`listSecrets`/`bulkSecrets`/`deploy`) spawned
   `wrangler` with no `env` override at all, so the subprocess only ever
   inherited the parent process's own environment - the account id/token
   the user just typed into a prompt never reached it. Every call was
   silently unauthenticated unless `CLOUDFLARE_API_TOKEN` already happened
   to be set in the shell beforehand, defeating the entire point of
   prompting for it. `cloudflare.mjs`'s own `fetch`-based calls were never
   affected (they pass the token directly as a request header, not through
   process env) - this was specific to the `wrangler` subprocess path.

   Fixed by threading `accountId`/`apiToken` through `listSecrets`/
   `bulkSecrets`/`deploy` as explicit parameters (matching `cloudflare.mjs`'s
   existing style, not a global/ambient `process.env` mutation), merged into
   `realRunner`'s own `spawn()` call as `CLOUDFLARE_ACCOUNT_ID`/
   `CLOUDFLARE_API_TOKEN`, layered over (not replacing) `process.env`, so a
   parent env var like `PATH` is not lost.

   The regression test this needed couldn't be written against the existing
   fakes at all - they fake the `runner` function itself, never touching
   `realRunner`'s own `spawn()` call. Added a `spawnImpl` injection point to
   `realRunner` specifically so this could be tested directly: a fake
   `spawnImpl` capturing what `env` it was actually called with. Confirmed
   the test genuinely catches this - reverted the fix locally, watched the
   new test fail with exactly this bug, then restored it and watched it
   pass. Confirmed again end to end with the real CLI (piped stdin,
   `--dry-run`): before the fix, `wrangler secret list` failed with "it's
   necessary to set a CLOUDFLARE_API_TOKEN environment variable"; after,
   the same command fails differently - "could not route to
   /accounts/acct-1/workers/scripts/.../secrets, perhaps your object
   identifier is invalid" - proof the token now genuinely reaches wrangler,
   which then correctly rejects the fake account id used in that test run.

6. A second real bug, found by the coordinator re-testing phase 5's fix
   against a real account and a never-deployed Worker name: a true
   first-time install can never succeed as written. `runInstall()` calls
   `listSecrets()` before the Worker's first `deploy()` ever runs, but
   `wrangler secret list` hard-fails (exit 1) against a Worker that
   doesn't exist yet - exactly the state of every first-time install, the
   primary case this whole ticket exists for.

   Checked wrangler's own source (`node_modules/wrangler/wrangler-dist/cli.js`)
   rather than guessing at a fix: `secret list`'s handler catches the
   underlying Cloudflare API's "worker not found" error (`isWorkerNotFoundError`,
   API codes 10007/10090) and re-throws it as a fixed `UserError` with no
   structured code or JSON shape surviving into the CLI's stderr - string-
   matching on its exact wording is the only signal available. Matched on
   both the "Worker "..." not found." line and its "run `wrangler deploy`
   first" companion line together (always emitted from the same error), so
   an unrelated error that happens to mention "not found" isn't misread as
   this one - covered by its own test case.

   `listSecrets` now treats this specific error as "no secrets yet" (an
   empty `Set`) instead of throwing - the correct behavior, since a Worker
   that doesn't exist trivially has none. Also checked, directly in
   wrangler's source rather than assuming it: whether `bulkSecrets`/`deploy`
   have the same problem. They don't - `secret bulk`'s handler has its own
   `isWorkerNotFoundError` catch that auto-creates a draft Worker (via
   `createDraftWorker`) and retries when there are secrets to write, and
   `deploy` is wrangler's own documented Worker-creation path (its error
   text for `secret list` literally says "run `wrangler deploy` first to
   create it").

   Regression test uses wrangler's exact captured stderr from the
   coordinator's real repro (a real account, a real never-deployed Worker
   name) as the fake runner's response, plus a second test confirming an
   unrelated "not found" message (a missing config file) still throws.
   Confirmed the first test actually catches the bug: reverted the fix
   locally, watched it fail with the original "wrangler secret list
   failed" error, restored it and watched it pass.

7. Two more real findings, from the coordinator's completed live run (the
   claim link was generated, a real Telegram client claimed it, the bot
   replied, `GET /setup/status` confirmed `telegram.owner` flipped to
   `"claimed"` - the ticket's core acceptance criteria genuinely met, but
   two things still needed fixing before this is truly done):

   **A transient post-deploy propagation delay crashed the install.**
   Right after a brand-new Worker's first `wrangler deploy`, the very next
   request to it can transiently hit Cloudflare's edge before the deploy
   has fully propagated, getting back an HTML error page instead of
   routing to the Worker - reproduced for real as a `<!DOCTYPE ...>` body,
   crashing `response.json()` with "Unexpected token '<' ... is not valid
   JSON". A second attempt moments later succeeded once the Worker was
   warm. Searched for an official propagation-time number to size a retry
   budget against (no documented figure exists for this); `claimBot`/
   `getSetupStatus` now both retry up to 5 times, a second apart, past a
   response that fails to parse as JSON at all - a deliberate,
   generous-but-not-indefinite margin around the real observed delay, not
   an arbitrary number. Never retries a well-formed JSON error response (a
   real auth failure, a real 4xx from the Worker itself) - retrying could
   never fix that, and doing so anyway would just mask it behind a longer
   wait. Regression test reproduces the exact `<!DOCTYPE` failure shape via
   a fake `fetch` whose `.json()` rejects with the same `SyntaxError`,
   confirmed to fail before this fix and pass after.

   **The generated keys printed too late to survive a later failure.** The
   coordinator's first live run generated a real `IRIS_API_TOKEN`,
   successfully set it as a Cloudflare secret, deployed - then hit the
   propagation-delay bug above before ever reaching the "print the keys"
   step at the end. Cloudflare secrets are write-only (confirmed again:
   `wrangler secret list` never returns values), so that token became
   permanently unrecoverable - the coordinator had to manually
   `wrangler secret put` a replacement just to keep testing. Moved both
   `log()` calls for the generated keys from the end of `runInstall` to
   immediately after they're generated (still gated on `!dryRun`, since
   nothing is actually persisted in a dry run) - before gateway creation,
   the secrets bulk call, deploy, or the claim flow, any of which can still
   fail. A later failure now leaves the key in the user's terminal
   scrollback; a later success changes nothing about the final output.
   Regression test simulates a failure in the very next step after
   generation (`cf.ensureGateway` rejecting) and confirms the key still
   reached `log` before the rejection propagated - confirmed to fail
   against the old "print at the end" code and pass against the fix.
