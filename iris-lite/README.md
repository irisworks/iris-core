# Iris Lite

**Your own Iris, with no server to run.** Message it on Telegram or drive it over
HTTP. It runs as a Cloudflare Worker with Durable Objects, remembers what you
tell it, works with files, searches the web, runs the code it writes and fires
reminders while you sleep.

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](../LICENSE)
[![CI](https://github.com/irisworks/iris-core/actions/workflows/ci.yml/badge.svg?branch=iris-lite)](https://github.com/irisworks/iris-core/actions/workflows/ci.yml)
[![Docs](https://img.shields.io/badge/docs-irisflow.dev-blue)](https://irisflow.dev/docs)

Iris Lite (`@irisworks/iris-lite`) is a separate product from the self-hosted
[Iris runtime](../README.md), and does not replace it. One deploy is one Iris
with one owner.

- **No server** - idle conversations sleep; there is no VM to patch or restart
- **Bring your own key** - Anthropic, OpenAI, Azure AI Foundry, Amazon Bedrock or any OpenAI-compatible endpoint, or Workers AI with no key; switch with one API call
- **Memory and files** - global, per-user and per-chat notes, plus a workspace for each conversation
- **Real tools** - web search and fetch, a browser, JavaScript in a locked-down Worker, GitHub, email, transcription, remote MCP servers, and an optional Linux shell
- **Secrets the model never sees** - encrypted at rest, injected on the server side and masked in replies
- **Asks first** - destructive shell commands, logins, OTPs and order confirmations wait for your Approve button in Telegram
- **Schedules** - one-off reminders and cron events with time zones

## Quickstart

You need:

- A Cloudflare account on the **Workers Paid plan** ($5/month, see [Costs](../docs/iris-lite-costs.md))
- A Cloudflare API token with **Workers Scripts Edit** and **AI Gateway Edit**, and your account id
- A Telegram bot token from [@BotFather](https://t.me/BotFather)
- A model API key (not needed for Workers AI)
- Node 22.19 or newer

```bash
git clone -b iris-lite https://github.com/irisworks/iris-core.git
cd iris-core/iris-lite
npm ci
node scripts/install.mjs     # add --dry-run to preview
```

The installer asks a few questions, deploys the Worker, and shows a QR code that
claims your bot. Press **Start** in Telegram and you are the owner.

**Save the `IRIS_API_TOKEN` and `IRIS_ENCRYPTION_KEY` it prints.** Cloudflare
never shows them again, and without the encryption key your stored secrets
cannot be read.

On a shared Cloudflare account, name your Worker `iris-lite-<person>-<thing>` so
you do not replace someone else's deploy.

### Without a terminal

The [Deploy to Cloudflare button](../docs/iris-lite-deploy-button.md) copies
[`template/`](template/) into your own GitHub repo and deploys it.

> **Not usable yet:** the template installs `@irisworks/iris-lite` from npm, and
> the package has not been published. Use the script above.

## Talking to Iris

**Telegram.** Message your bot. It answers only its owner, in private chats,
groups and topics, and each chat or topic is its own conversation. Send
documents, photos, voice notes or video (up to 20 MB). Commands: `/reset`,
`/stop`, `/compact`. More in [Telegram](../docs/iris-lite-telegram.md).

**HTTP.** Every route needs `Authorization: Bearer $IRIS_API_TOKEN`, except
`GET /health`, the `GET /setup` page and the Telegram webhook, which checks its
own secret.

```bash
URL=https://<your-worker>.<your-subdomain>.workers.dev
AUTH="Authorization: Bearer $IRIS_API_TOKEN"

# create a conversation, then talk to it using the returned id
curl -X POST "$URL/sessions" -H "$AUTH"
curl -X POST "$URL/sessions/<id>/message" -H "$AUTH" -d '{"text":"what can you do?"}'
```

| Route | Purpose |
|---|---|
| `GET /setup/status` | What is configured and what is missing. Start here when something fails |
| `/sessions`, `/sessions/:id/...` | Create, message, stream, read history, stop, reset, upload, delete ([Sessions](../docs/iris-lite-sessions.md)) |
| `PUT /config/model` | Change provider, model or key without a redeploy |
| `/secrets`, `/secrets/:name` | Manage encrypted secrets |
| `/mcp/servers`, `/mcp/servers/:name` | Connect remote MCP servers |
| `POST /event` | Schedule an event |

## Models

Set `IRIS_MODEL_PROVIDER`, `IRIS_MODEL_API_KEY` and optionally `IRIS_MODEL`, or
change them on a running Worker:

```bash
curl -X PUT "$URL/config/model" -H "$AUTH" \
  -d '{"provider":"openai","apiKey":"sk-...","model":"<model-id>"}'
```

| Provider | Key | Notes |
|---|---|---|
| `anthropic` (default) | yes | Through Cloudflare AI Gateway |
| `openai` | yes | Through Cloudflare AI Gateway |
| `workers-ai` | no | The limited, no-key option |
| `azure-foundry` | yes | Needs `model` and `baseUrl` |
| `custom` | yes | Any OpenAI-compatible HTTPS endpoint; needs `model` and `baseUrl` |
| `amazon-bedrock` | yes | A Bedrock API key, created in the same Region as `IRIS_MODEL_REGION` |

A missing key fails the turn; Lite never falls back to another provider. See
[Models](../docs/iris-lite-models.md).

## Tools

| Tool | Needs |
|---|---|
| Files (`read`, `write`, `edit`, `ls`, `grep`, `delete`), `memory`, `schedule` | nothing |
| `web_fetch`, `web_search` | the `AI` binding; search also needs AI Gateway credits or a provider key |
| `run_code` | the `LOADER` binding (Workers Paid) |
| `browser` | the `BROWSER` and `LOADER` bindings |
| `github`, `search_web` | the `GITHUB-TOKEN` or `PERPLEXITY-API-KEY` secret |
| `send_email`, `transcribe_audio` | the `RESEND-API-KEY` or `OPENAI-API-KEY` secret; offered only once set |
| `service_fetch`, `secrets` | your stored secrets |
| `mcp__<server>__<tool>` | a remote MCP server (Streamable HTTP only) |
| `bash` | the sandbox deploy, below |

Add a secret the agent can use but never read:

```bash
curl -X PUT "$URL/secrets/GITHUB-TOKEN" -H "$AUTH" -d '{"value":"ghp_...","proxyOnly":true}'
```

### Shell sandbox (optional)

`bash` runs in a per-conversation Cloudflare container with no outbound network,
separate from the conversation's files. It is off by default. Turn it on with:

```bash
npx wrangler deploy -c wrangler.sandbox.jsonc --name <your-worker>
```

This changes how Durable Object classes are declared, so try it on a throwaway
deploy first. See [Shell sandbox](../docs/iris-lite-sandbox.md).

## Configuration

Secrets are set with `npx wrangler secret put <NAME> --name <your-worker>`;
plain variables go in `wrangler.jsonc`.

| Name | Purpose |
|---|---|
| `IRIS_API_TOKEN` | Required. Bearer token for the API |
| `IRIS_ENCRYPTION_KEY` | Required. Base64 of 32 random bytes. No rotation yet |
| `TELEGRAM_BOT_TOKEN` | Turns on Telegram |
| `IRIS_MODEL_PROVIDER`, `IRIS_MODEL`, `IRIS_MODEL_API_KEY` | Model choice |
| `IRIS_EMAIL_FROM`, `IRIS_WEB_SEARCH_PROVIDER` | Email sender; `ceramic` (default), `exa` or `linkup` |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | One [Langfuse trace](../docs/iris-lite-langfuse.md) per turn |

Full list: [Configuration reference](../docs/iris-lite-configuration.md).

## How it works

```
Telegram ─┐
          ├─> Worker (auth, routes) ─┬─> IrisChannel     one per conversation:
HTTP API ─┘                          │                   agent loop, transcript,
                                     │                   chat memory, files
                                     └─> IrisWorkspace   exactly one: sessions,
                                                         settings, secrets, global
                                                         and user memory, schedules
```

Model calls go through the `AI` binding (AI Gateway or Workers AI), or straight
to the endpoint for Azure, Bedrock and custom providers.

## Limits

- Files: 25 MB each, 100 MB per conversation
- Memory: 8 KB per layer
- Schedules: 100 events per conversation; the agent can repeat at most every 5 minutes
- MCP: no stdio servers
- Skills: only the bundled ones; no user-added skills
- No web UI, no Slack, no sub-agents, no multi-tenant hosting
- The command approval check is a guard against accidents, not a security boundary

## Operating

```bash
curl -H "$AUTH" "$URL/setup/status"      # health and configuration
npx wrangler tail <your-worker>          # live logs
```

Upgrade by re-running the installer or redeploying with `--name <your-worker>`.
**There is no downgrade:** conversation storage only migrates forward. See
[Upgrading](../docs/iris-lite-upgrading.md) and
[Troubleshooting](../docs/iris-lite-troubleshooting.md).

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build
```

```
iris-lite/
├── src/          # the Worker: agent, http, tools, secrets, sessions, transports, ...
├── scripts/      # install.mjs, the one-command installer
├── template/     # what a Deploy-button user gets
├── test/
├── wrangler.jsonc          # standard deploy
└── wrangler.sandbox.jsonc  # with the shell sandbox
```

Changes go to the `iris-lite` branch, with a [CHANGELOG](CHANGELOG.md) entry.
Publishing is manual, see [RELEASING](../docs/RELEASING.md). Design background:
[architecture and build plan](https://github.com/irisworks/iris-core/blob/main/docs/plans/2026-12-10-iris-lite-architecture-and-build-plan.md).

## License

Apache License 2.0 - see [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
