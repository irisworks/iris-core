---
title: Iris Lite - Deploy button
description: Screen-by-screen walkthrough of the no-terminal Cloudflare install.
---

# Deploy button walkthrough

The [Deploy to Cloudflare button](../README.md#iris-lite-serverless) is the
no-terminal install: no `node`, no `wrangler`, nothing typed. Prefer a
terminal? See [the installer script](iris-lite-install#the-script) instead - this page
covers the button.

1. **Sign in.** Cloudflare asks you to sign in (or create an account), then
   GitHub. Both are one-time; your next deploy (a push to the repo this
   creates) skips straight to redeploying.
2. **Choose where it goes.** You pick a GitHub account/org and a repo name.
   The button forks `iris-lite/template/` as the new repo's root - nothing
   else from this project comes with it.
3. **Fill in the form.** Five fields, all required:
   - `IRIS_API_TOKEN` - locks every route but `GET /health`. The form can't
     generate one for you: run `openssl rand -base64 32` (or the one-liner
     in the form's own description) and paste the result.
   - `IRIS_ENCRYPTION_KEY` - encrypts stored secrets. Same idea:
     `openssl rand -base64 32`.
   - `TELEGRAM_BOT_TOKEN` - from [@BotFather](https://t.me/BotFather).
   - `IRIS_MODEL_PROVIDER` - pre-filled `anthropic`; change it to `openai` or
     `workers-ai` if you'd rather.
   - `IRIS_MODEL_API_KEY` - your key for whichever provider you chose above.
     Picked `workers-ai`? It's not used - type anything, the form still asks.
4. **Deploy.** Cloudflare builds and deploys the Worker, with its Durable
   Objects and migrations already wired up - nothing else to configure.
5. **Claim the bot.** Open `https://<your-worker>.workers.dev/setup` in a
   browser, paste the `IRIS_API_TOKEN` you generated in step 3, and click
   **Claim**. The page shows a `t.me` link - open it in Telegram and send any
   message. The page polls and tells you the moment it's claimed; close it
   once it says so.
6. **Talk to it.** Message your bot on Telegram. A later push to the repo
   this created redeploys automatically, without losing the claim.

Something not working? [`GET /setup/status`](iris-lite.md) (same bearer
token) reports what's configured and what's missing, in plain words.
