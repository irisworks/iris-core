---
title: Iris Lite - Langfuse tracing
description: Sending one trace per turn, in the same shape as the self-hosted runtime's.
---

# Tracing (Langfuse)

Lite can send one Langfuse trace per turn, in the same shape as the self-hosted
runtime's, so existing dashboards keep working.

- It is off unless `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` are set on the Worker
  (the secret key with `wrangler secret put LANGFUSE_SECRET_KEY`, not as a plain variable; add `--name <worker>` if the installer deployed under a custom Worker name). `LANGFUSE_ENABLED=false` switches it off even with keys.
- `LANGFUSE_HOST` (or `LANGFUSE_BASE_URL`) is the server, `https://cloud.langfuse.com`
  by default. `LANGFUSE_ENVIRONMENT` and `LANGFUSE_RELEASE` label the traces, and
  `LANGFUSE_TIMEOUT_MS` (5000 by default) bounds each request.
- Each trace is named `iris-turn`. The conversation is the Langfuse session, every model
  call is a generation with its tokens and cost, and every tool call is a tool
  observation with its input and result. Cost is $0 for the `azure-foundry`/`custom` direct
  lane unless you set `costPerMillionInput`/`costPerMillionOutput` - see
  [Configuration](iris-lite-configuration).
- `LANGFUSE_CAPTURE_IO=false` keeps names, timings, tokens and cost but sends no prompt,
  reply or tool payload.
- The trace is sent right after the answer is delivered, so it never delays a reply. The
  next message waits for the export for at most 2 seconds. A Langfuse outage never
  changes a reply.
- A turn that ends in a model error is not traced yet.

See [Configuration](iris-lite-configuration) for every `LANGFUSE_*` variable.
