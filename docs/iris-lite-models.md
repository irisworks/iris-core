---
title: Iris Lite - Models
description: Bring your own key, or the no-key Workers AI option, and how to change it without a redeploy.
---

# Models

Bring your own key is the default; Workers AI is the no-key-needed option.

- `IRIS_MODEL_PROVIDER` is `anthropic` (the default), `openai` or
  `workers-ai`. `IRIS_MODEL_API_KEY` is required for the first two, ignored
  for the third. `IRIS_MODEL` optionally overrides each provider's default
  model id. See [Configuration](iris-lite-configuration) for defaults.
- Calls go through Cloudflare AI Gateway via the `AI` binding - confirmed
  against a real account to genuinely forward the key and to answer a
  missing-key request with an explicit error, never a silent charge.
- With `anthropic`/`openai` and no key resolved, a turn fails cleanly with a
  `model_key_missing` error - never a quiet fallback to Workers AI. See
  [Troubleshooting](iris-lite-troubleshooting) if this happens unexpectedly.
- `PUT /config/model` (`{ provider, apiKey?, model? }`) changes it without a
  redeploy: `provider`/`model` land in the plain settings, the key goes
  through the encrypted secrets store as `model-api-key` - never the plain
  table. The response reports which key source is active (`env`, `api` or
  `missing`), which `GET /setup/status` also reports.
- The Workers AI path defaults to a tool-calling-capable model
  (`@cf/openai/gpt-oss-120b`, confirmed against the account), and a
  conversation on it is told to mention, once, that it is the limited,
  no-key-needed option.
