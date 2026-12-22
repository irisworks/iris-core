---
title: Iris Lite - Installing
description: Two ways to go from a Cloudflare account to a claimed Telegram bot, with or without a terminal.
---

# Installing Iris Lite

Two routes reach the same place - a deployed Worker with a claimed Telegram
bot. Pick whichever fits: the script if you're comfortable in a terminal, the
Deploy button if you'd rather not touch one.

| | Script | Deploy button |
|---|---|---|
| Feels like the self-hosted VM install | Yes | No |
| Needs a terminal | Yes | No |
| Webhook and claim | Automated | A short post-deploy step |
| Upgrades | Re-run the script, or bump the dependency | Bump the dependency in your repo; it redeploys on push |

## The script

`node scripts/install.mjs`, run from `iris-lite/`, is one command from a
Cloudflare account to a claimed Telegram bot.

- Sign in with a pasted Cloudflare API token (needs Workers Scripts Edit and
  AI Gateway Edit) - `wrangler login` is not required.
- Asks for the Worker name (or takes `--name <worker>` and does not ask).
  The default is `iris-lite-dev`; on a shared account use the team rule
  `iris-lite-<person>-<thing>`, so two people never replace each other's
  deploy. Lowercase letters, digits and dashes, at most 63 characters. The
  name is passed to every wrangler call (`secret list`, `secret bulk`,
  `deploy --name`), so `wrangler.jsonc` stays untouched. If a Worker with that
  name is already on the account, it asks before going on, every time (an
  upgrade of your own Worker or a replacement of someone else's look the same
  to it), straight after the name and before the other questions. Later `wrangler` commands on a Worker with
  a custom name need `--name <worker>` too (for example
  `npx wrangler deploy --name <worker>` to upgrade, or
  `wrangler secret put <NAME> --name <worker>`), or they act on the name in
  `wrangler.jsonc`.
- Asks for the Telegram bot token and checks it with Telegram (`getMe`) right
  away, on every run and also under `--dry-run` (so a dry run needs to reach
  Telegram). The check comes before the script stores or deploys anything: a
  wrong token stops it with "Telegram rejected this bot token" and changes
  nothing. If Telegram itself is down or rate limiting, it says to try again
  instead of calling the token wrong.
- Asks for a model provider (`anthropic`, `openai` or `workers-ai`) with its
  key, and optionally a model id. The other providers (`azure-foundry`,
  `custom`, `amazon-bedrock`) are set after install: see
  [Configuration](iris-lite-configuration) and [Models](iris-lite-models).
- Generates `IRIS_API_TOKEN` and `IRIS_ENCRYPTION_KEY` once; a re-run never
  regenerates either (that would orphan every secret already encrypted
  under the old key) - it checks `wrangler secret list` first and keeps
  what is already there. Both are printed immediately after they're
  generated, before anything that could still fail (creating the AI
  Gateway, setting secrets, deploying, claiming) - save them right away,
  since Cloudflare never returns a secret's value again.
- Creates the AI Gateway (checks first, so a re-run never tries to create
  one that already exists), sets the Worker's secrets, and runs
  `wrangler deploy --name <worker>` - which also creates the Durable Objects
  and runs their migrations.
- Claims the Telegram bot and prints the `t.me` link as a scannable
  terminal QR code, retrying briefly past the short delay a brand-new
  Worker can take to go live, then waits until it is claimed.
  On a re-run `IRIS_API_TOKEN` already exists and cannot be read back, so the
  script asks for it (optional, press Enter to skip) and, if given, checks the
  claim status and claims the same way. If you skip, it prints the exact
  `curl` commands for `POST /telegram/claim` and `GET /setup/status` to run
  yourself with your saved token. The installer never logs the token, but what
  you type is shown on screen like the other prompts. A pasted token the Worker
  rejects also falls back to those commands.
- If a claim step fails (for example with a network error), the message names
  the step and the network cause, says the Worker is already deployed at its
  URL but may not be claimed yet, and tells you to claim it at `<url>/setup`
  with your saved `IRIS_API_TOKEN`, or to re-run and paste the token when asked.
  The script also shortens Node's per-address connection attempt timeout to 2
  seconds (unless you set one via `NODE_OPTIONS`), which avoids `fetch failed`
  timeouts to `workers.dev` on WSL2 with Node 22.
- `--dry-run` reports what it would do, without doing any of it.
- Safe to run again - that is also the upgrade path. See
  [Upgrading](iris-lite-upgrading).

## The Deploy button

Click "Deploy to Cloudflare" in the repo's README, sign in to Cloudflare and
GitHub, and fill in a short form - Cloudflare builds it from the template's
`.dev.vars.example` and the field descriptions in `package.json`. Today that
form asks for five things, all required (they match the secrets declared in
the template's `package.json` and `.dev.vars.example`):

- **`IRIS_API_TOKEN`** - locks down every route but `GET /health`. The form
  can't generate a value for you; the field's own description tells you how
  (`openssl rand -base64 32`, or anything else long and random).
- **`IRIS_ENCRYPTION_KEY`** - encrypts stored secrets. Also generated by hand
  the same way (it must be exactly 32 random bytes, base64-encoded).
- **`TELEGRAM_BOT_TOKEN`** - from [@BotFather](https://t.me/BotFather).
- **`IRIS_MODEL_PROVIDER`** - pre-filled `anthropic`; `openai` and `workers-ai`
  also work here.
- **`IRIS_MODEL_API_KEY`** - your key for the provider you chose.

You can change the model fields later with `PUT /config/model` (no redeploy
needed), and other secrets with `wrangler secret put <NAME>`. The page
[Deploy button](iris-lite-deploy-button) walks through the form step by step.

Cloudflare clones the template folder into a new repo in your GitHub account
(as that repo's root), creates the Durable Objects and runs their
migrations, and redeploys automatically on every push to that repo.

**Claiming without a terminal**: open `https://<your-worker>.workers.dev/setup`.
It is a small page the Worker serves itself. Paste your `IRIS_API_TOKEN`, and the
page calls `POST /telegram/claim` for you and shows the `t.me` link as text you can
click or copy (there is no QR code on this page). Open the link in Telegram and send
`/start`; the page then says the bot is claimed. If you prefer, call
`POST /telegram/claim` yourself with `curl` (see [Telegram](iris-lite-telegram)).
The page is served with a strict Content-Security-Policy (inline code only with a
per-response nonce, no other origins), `X-Frame-Options: DENY` so no other site can
embed it, `nosniff`, `Referrer-Policy: no-referrer` and `Cache-Control: no-store`.
It shows everything the Worker returns as plain text, and links only to `t.me` or
`telegram.me` (any other claim link shows "Unexpected claim link").
