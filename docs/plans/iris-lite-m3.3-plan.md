# M3.3: Deploy button, form, deploy script, no-terminal claim — plan

Ticket: IRIS-260. Blocked by M3.2 (done) and M2.6 (done). Built against
the current `iris-lite` tip, which has M3.1's installer and M3.2's
publishable package/fixed template merged in.

## What this ticket is

The no-terminal install path: a "Deploy to Cloudflare" button, a form built
from `.dev.vars.example`/`package.json`, and - since the Deploy button
flow has no terminal to run `scripts/install.mjs` in - a browser page,
`GET /setup`, that drives the exact same `POST /telegram/claim` /
`GET /setup/status` routes the terminal installer already uses.

## The `.dev.vars.example` tension, and how it's resolved here

M3.2 trimmed `.dev.vars.example` to only `IRIS_API_TOKEN`/
`IRIS_ENCRYPTION_KEY` - the two secrets a user must generate themselves,
with everything else left for later (`wrangler secret put`, the terminal
installer, or `PUT /config/model`). That's correct for the **terminal**
path, which prompts interactively across several steps.

The Deploy button has no later step at all: per the spike (IRIS-245),
there is no end screen, and the only post-deploy action is the `deploy`
script running in the build. Whatever isn't on the form never gets set.
This ticket's own wording lists the Telegram bot token and the model
provider/key as things the form must also collect - a **wider** required
set than M3.2 left behind, and that's deliberate, not a conflict: M3.2's
scope was the terminal installer; this ticket's scope is the form.

Resolved by giving `.dev.vars.example` a non-blank, sensible default for
`IRIS_MODEL_PROVIDER` (`anthropic`) so the form pre-fills it instead of
blocking on a blank value, and listing `IRIS_API_TOKEN`,
`IRIS_ENCRYPTION_KEY`, `TELEGRAM_BOT_TOKEN` and `IRIS_MODEL_API_KEY` as
genuinely required (blank, user must fill). `IRIS_MODEL` stays out
entirely - it's optional with a per-provider default, exactly as M1.9
already designed it, and nothing about the Deploy button changes that.

**Known rough edge, not solved here**: a user who wants `workers-ai` (no
key needed) still sees `IRIS_MODEL_API_KEY` as a required field on a
static form, since the form has no conditional logic. Documented, not
fixed - flagged for whoever picks this up next.

## Not performed live

No Cloudflare account, GitHub account for a throwaway repo, or Telegram
bot token were available. Nothing was deployed via the actual Deploy
button, no real repo was created, no real claim happened. Verified
instead: `GET /setup`'s logic against fakes, `wrangler deploy --dry-run`
for the template (needs no account), and the deploy script's own
idempotency (it's just `wrangler deploy`, already proven idempotent by
every upgrade path in this project). The coordinator has real Cloudflare
and Telegram credentials from earlier in this session and may complete
the live verification once this is merged.

## What's built

1. `GET /setup`: a static HTML+JS page, open (no bearer gate on the page
   itself - it's just markup, no secrets), that asks for the API token in
   a form field, then calls `POST /telegram/claim` and `GET /setup/status`
   with it from the browser exactly as the terminal installer's
   `claim.mjs` does over HTTP - same routes, same auth, browser instead of
   terminal. Shows the `t.me` link as a clickable link plus a QR code
   (a small dependency-light client-side QR renderer, inlined, not an
   external script tag, so the page works with no network access beyond
   the Worker itself).
2. `.dev.vars.example` / `template/package.json`'s `cloudflare.bindings`
   descriptions updated per the reconciliation above.
3. README's Deploy-to-Cloudflare button. Points at the `iris-core` repo's
   `iris-lite/template` subfolder per Cloudflare's own documented
   deploy-button URL shape (`https://deploy.workers.cloudflare.com/?url=<repo-url>`).
   **Flagged, not fixed**: the spike's own finding is that the chosen
   subfolder becomes the root of a *new* repo the button creates - this
   works deploying from `iris-core` as the source repo; no separate
   `iris-lite-template` repo needs to exist first.
4. Docs: a screen-by-screen walkthrough page.
