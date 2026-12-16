# M3.2: Publish @irisworks/iris-lite and fix the template — plan

Ticket: IRIS-259. Blocked by M2 (done — `iris-lite`'s current tip has all of M1
and M2 merged). Plan: section 15 (packages/upgrades), section 12 (the version
shape in `/setup/status`).

## What this ticket is

A user's repo is a thin template — `wrangler.jsonc`, `package.json`, a
`src/index.ts` that re-exports the Worker and the two object classes — that
depends on `@irisworks/iris-lite`. Today that package is `"private": true`
and the template still points at its stale `0.1.0`, so neither `npm install`
nor the Deploy button can work. This ticket makes the package publishable,
adds a real (manual-only) publish workflow, fixes the template's actual
Deploy-button blockers, and fills in `/setup/status`'s `latestVersion`.

## Open item, not resolved here

The ticket itself flags this, carried over from IRIS-244: **a second owner
and 2FA on the `@irisworks` npm scope are not verified, and the pasted
`NPM_TOKEN` should be rotated.** These are npmjs.com account-administration
tasks only a human (Rohit) can do — nothing in this PR touches them, and
nothing here performs a real `npm publish` or touches npmjs.com account
settings. The workflow this ticket builds is correct and ready to use once
those are settled; until then, it simply has nothing to safely run against.

A second open item: the `npm-publish` GitHub Environment currently allows
deployment only from `main` (branch) and `npm-v*` (tag) — it needs a
`lite-v*` tag pattern added before this ticket's workflow can ever run for
real. That is a repo-admin API call, not a code change in this PR — the
coordinator handles it separately.

## Design decision: what "main" means for iris-lite's publish guard

`iris-runtime`'s own `scripts/check-npm-publish.sh` checks that a tagged
commit is reachable from `origin/main` — reasonable for `iris-runtime`,
whose code already lives on `main`. `iris-lite`'s code does not: all of
M1-M3 lives on the long-running `iris-lite` integration branch, which has
not merged into `main` yet. Hard-coding `main` into an `iris-lite` publish
guard would make every real publish attempt fail immediately, for a reason
that has nothing to do with the release itself.

Fix: a sibling script, `scripts/check-npm-publish-lite.sh`, identical in
structure to the existing one but checking against `origin/iris-lite`
(overridable via `MAIN_REF`, same convention as the original), and reading
`iris-lite/package.json`'s version instead of `iris-runtime/package.json`'s.
Not a parameterized rewrite of the original script, a separate file - the
tag prefix (`lite-v` vs `npm-v`), the branch, and the package path all
differ, and keeping them separate means a future change to one package's
guard can't silently affect the other's.

## Phase 2: make the package publishable

- Remove `"private": true` from `iris-lite/package.json`; add
  `"publishConfig": { "access": "public", "provenance": true }` (scoped
  packages default to private on npm without this).
- Ship a built `dist/`, not the TypeScript source, per the ticket's own
  recommendation: a user's own `tsconfig.json` (strict settings, different
  `lib`, etc.) can't break what wrangler's bundler compiles. Mirrors
  `iris-runtime`'s own proven setup exactly: `tsconfig.build.json` (separate
  from the one used for typecheck/tests), `"build": "tsc -p
  tsconfig.build.json"`, `"main": "./dist/index.js"`, `"types":
  "./dist/index.d.ts"`, `"files": ["dist", "CHANGELOG.md"]`.
- `exports`: just `"."` and `"./package.json"` - `iris-lite`'s only real
  consumer is the template, and the template only ever imports `default`,
  `IrisChannel`, `IrisWorkspace` from the package root (confirmed:
  `template/src/index.ts`). No subpath map needed, unlike `iris-runtime`'s
  many subpaths.
- Confirmed by actually running `npm pack` and inspecting the tarball
  contents, not just trusting the config - see phase 2's own PR for the
  exact command and output.

## Phase 4: the template's actual Deploy-button blockers

- `.dev.vars.example` listed every optional field blank
  (`TELEGRAM_BOT_TOKEN=`, `IRIS_MODEL_PROVIDER=gateway`,
  `IRIS_MODEL_API_KEY=`, `IRIS_MODEL=`) - confirmed via Cloudflare's own
  deploy-button docs (fetched directly, not guessed) that the button treats
  every listed `.dev.vars.example` entry as a required form field with no
  "optional" marker support at all; a blank one blocks the deploy. Kept only
  the two fields `Env` actually declares non-optional and that gate the
  whole Worker being usable at all (`IRIS_API_TOKEN`, `IRIS_ENCRYPTION_KEY`).
  Dropped `TELEGRAM_BOT_TOKEN`/`IRIS_MODEL_PROVIDER`/`IRIS_MODEL_API_KEY`/
  `IRIS_MODEL` entirely from the file - all four are optional in `Env`
  (`?:`), the Worker deploys and the sessions API works fully without them,
  and the stale `IRIS_MODEL_PROVIDER=gateway` default was wrong anyway (the
  real values, since M1.9, are `anthropic`/`openai`/`workers-ai`). A user
  configures these later via `wrangler secret put`, the M3.1 installer
  script, or `PUT /config/model` - all already documented in
  `docs/iris-lite.md`.
- Added a `cloudflare.bindings.<NAME>.description` block to
  `template/package.json` for the two fields that do appear in the form
  (confirmed exact shape by fetching Cloudflare's own deploy-button docs
  directly - top-level `cloudflare`, then `bindings`, then one object per
  binding name with a `description` string; inline markdown supported).
  Nothing else needs a description there - a field not listed in
  `.dev.vars.example` doesn't appear as a form field at all, so there's
  nothing for a `cloudflare.bindings` entry to attach to.
- `wrangler.jsonc` didn't set `workers_dev`/`preview_urls` at all - set both
  explicitly (`true`), matching what a Deploy-button-created Worker needs to
  actually be reachable without extra manual configuration.
- `template/package.json`'s dependency on `"@irisworks/iris-lite": "0.1.0"`
  was pointing at the *private* package's own version - now that the
  package is publishable, this becomes a real, resolvable version number
  rather than a structural problem; kept in sync with whatever
  `iris-lite/package.json`'s own version is.

## Phase 5: CI template-smoke job

The one piece of the acceptance criteria fully verifiable without a real
publish: `npm pack` the main package, install the template against that
tarball (not the registry), `wrangler deploy --dry-run` from inside it - no
Cloudflare account needed, confirmed in earlier tickets' own CI bundle-check
steps. Genuinely run, not just configured - see phase 5's own PR for the
actual command output.

## Phase 6: `/setup/status`'s `latestVersion`

`GET https://registry.npmjs.org/@irisworks/iris-lite/latest`, cached in
`IrisWorkspace`'s `settings` table for a few hours, `null` (never a throw)
when the registry can't be reached or the package isn't found. Since the
package is not actually published yet, every live check against the real
registry during this work returns 404 - that is the real, current,
correctly-handled "not reachable" path, not a stand-in for one; the
"registry reachable, returns a real version" path is exercised only against
a fake fetch in the unit tests, not a live one.
