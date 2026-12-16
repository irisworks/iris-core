---
title: Iris Lite - Models
description: Bring your own key, or the no-key Workers AI option, and how to change it without a redeploy.
---

# Models

Bring your own key is the default; Workers AI is the no-key-needed option.

- `IRIS_MODEL_PROVIDER` is `anthropic` (the default), `openai`,
  `workers-ai`, `azure-foundry` or `custom`. `IRIS_MODEL_API_KEY` is required
  for all but `workers-ai`. `IRIS_MODEL` optionally overrides the provider's
  default model id; direct providers require an explicit id. See [Configuration](iris-lite-configuration) for defaults.
- `anthropic` and `openai` calls go through Cloudflare AI Gateway via the
  `AI` binding - confirmed against a real account to genuinely forward the key
  and to answer a missing-key request with an explicit error, never a silent
  charge.
- With `anthropic`/`openai` and no key resolved, a turn fails cleanly with a
  `model_key_missing` error - never a quiet fallback to Workers AI. See
  [Troubleshooting](iris-lite-troubleshooting) if this happens unexpectedly.
- `PUT /config/model` (`{ provider, apiKey?, model?, baseUrl? }`) changes it
  without a redeploy: `provider`/`model`/`baseUrl` land in the plain settings, the key goes
  through the encrypted secrets store as `model-api-key` - never the plain
  table. The response reports which key source is active (`env`, `api` or
  `missing`), which `GET /setup/status` also reports. The updated model is
  applied before the next turn, including in sessions already open; a running
  turn is not interrupted.
- Azure AI Foundry (`azure-foundry`) and custom OpenAI-compatible endpoints
  (`custom`) use the direct lane, not Cloudflare AI Gateway. Configure these
  with `IRIS_MODEL_BASE_URL` or `PUT /config/model`'s `baseUrl`; Foundry URLs
  must use HTTPS and a `*.cognitiveservices.azure.com` host. A direct model
  needs an explicit model/deployment id and API key. The key is stored in the
  encrypted secrets store, while the URL is stored as a non-secret setting.
  Direct calls do not receive AI Gateway logging or spend limits. Amazon
  Bedrock is not included; it requires a separate runtime compatibility spike.
- The Workers AI path defaults to a tool-calling-capable model
  (`@cf/openai/gpt-oss-120b`, confirmed against the account), and a
  conversation on it is told to mention, once, that it is the limited,
  no-key-needed option.
