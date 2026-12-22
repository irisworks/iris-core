---
title: Iris Lite - Models
description: Bring your own key, or the no-key Workers AI option, and how to change it without a redeploy.
---

# Models

Bring your own key is the default; Workers AI is the no-key-needed option.

- `IRIS_MODEL_PROVIDER` is `anthropic` (the default), `openai`,
  `workers-ai`, `azure-foundry`, `custom` or `amazon-bedrock`. `IRIS_MODEL_API_KEY`
  is required for all but `workers-ai`. `IRIS_MODEL` optionally overrides the provider's
  default model id; direct providers require an explicit id. See [Configuration](iris-lite-configuration) for defaults.
- `anthropic` and `openai` calls go through Cloudflare AI Gateway via the
  `AI` binding - confirmed against a real account to genuinely forward the key
  and to answer a missing-key request with an explicit error, never a silent
  charge.
- With `anthropic`/`openai` and no key resolved, a turn fails cleanly with a
  `model_key_missing` error - never a quiet fallback to Workers AI. An `IRIS_MODEL`/`model` that
  isn't in that provider's catalogue fails with `model_unknown` instead - a config mistake, not a
  missing key (IRIS-329). Either way the real reason reaches `POST /sessions/:id/message`, a
  polled operation and the stream's `failed` status event as `detail`, not just the bare category.
  See [Troubleshooting](iris-lite-troubleshooting) if this happens unexpectedly.
- `PUT /config/model` (`{ provider, apiKey?, model?, baseUrl?, region? }`) changes it
  without a redeploy: `provider`/`model`/`baseUrl`/`region` land in the plain settings, the key goes
  through the encrypted secrets store as `model-api-key` - never the plain
  table. The response reports which key source is active (`env`, `api` or
  `missing`), which `GET /setup/status` also reports. The updated model is
  applied before the next turn, including in sessions already open; a running
  turn is not interrupted. `region` only matters for `amazon-bedrock` - see below.
- Azure AI Foundry (`azure-foundry`) and custom OpenAI-compatible endpoints
  (`custom`) use the direct lane, not Cloudflare AI Gateway. Configure these
  with `IRIS_MODEL_BASE_URL` or `PUT /config/model`'s `baseUrl`; Foundry URLs
  must use HTTPS and a `*.cognitiveservices.azure.com` host. A direct model
  needs an explicit model/deployment id and API key. The key is stored in the
  encrypted secrets store, while the URL is stored as a non-secret setting.
  Direct calls do not receive AI Gateway logging or spend limits. Amazon
  Bedrock has its own lane, described below.
- The Workers AI path defaults to a tool-calling-capable model
  (`@cf/openai/gpt-oss-120b`, confirmed against the account), and a
  conversation on it is told to mention, once, that it is the limited,
  no-key-needed option. That model's "Harmony" chat format uses special
  tokens (`<|start|>`, `<|channel|>`, `<|message|>`, ...) to separate channels
  inside one completion; the model wire doesn't parse that format, so a token
  the model emits as plain content instead of a real boundary can ride along
  unparsed. Iris Lite strips a leaked token before a reply reaches a person,
  as a backstop, not a real Harmony parser.

## Amazon Bedrock

Iris Lite can call Amazon Bedrock through its Converse API. Set
`IRIS_MODEL_PROVIDER=amazon-bedrock`, then configure `IRIS_MODEL_API_KEY` as a
Worker secret and the Region to the AWS Region where the bearer API key
was created - either `PUT /config/model`'s `region` field, or the
`IRIS_MODEL_REGION` Worker secret as the deploy-time default (an override from
`PUT /config/model` wins when both are set). A Bedrock bearer key is itself
region-scoped (presigned for one specific Region), so a mismatch here is the
most common first-run mistake: it surfaces as `model_key_missing` naming the
wrong Region, not an auth-style failure. The default region is `us-east-1`;
the default model is `us.anthropic.claude-sonnet-4-6`. Set `IRIS_MODEL` to use
another Bedrock model available in that Region.

The Worker sends a bearer token directly to Bedrock with `fetch`; it does not
use AWS SigV4 signing or the Node.js AWS SDK. The configured key must be a
Bedrock bearer API key permitted to invoke the selected model. Short-term keys
expire, so rotate them before expiry. Bedrock responses are buffered before
being returned to the agent, and Lite records token counts but does not estimate
Bedrock model costs yet.
