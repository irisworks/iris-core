---
title: Iris Lite - Costs
description: What Iris Lite needs on Cloudflare, and roughly what it costs to run.
---

# Costs

## What Iris Lite needs

- **Workers Paid plan ($5/month)** for the agent as designed.
- **Durable Objects (SQLite-backed)**: `IrisChannel` and `IrisWorkspace`.
- **AI Gateway**: model calls on the gateway lane.
- **Workers AI**: the optional, no-key model path.
- **Dynamic Workers (`LOADER` binding)**: for tools that run generated code. Paid only, in open beta.

## Free vs Paid

| Need | Free | Paid |
|---|---|---|
| Telegram chat, sessions API | Probably works if the 10 ms CPU per request holds (untested) | Yes |
| History, memory, schedules, secrets | Yes, within 100k row writes a day and 1 GB per object | Yes, 10 GB per object |

A Free deploy is only a limited demo, and whether even that works depends on
an unmeasured CPU limit - **the Paid plan is what Iris Lite is designed for**,
and it's what the install routes assume.

## Storage and request cost

- **Storage**: 5 GB-month included, then $0.20 per GB-month, billed on what
  is actually stored. 10 GB is a per-object ceiling, not a charge.
- **Rows written**: 50 million a month included, then $1.00 per million.
- **Rows read**: 25 billion a month included, then $0.001 per million.
- **Compute**: 1 million requests and 400,000 GB-s a month included.
- **Realistic for a personal deploy**: a transcript is text and compaction
  keeps it small, so normal use sits inside the included allowance. Files are
  what can grow - the per-conversation caps (see [Files](iris-lite-files))
  exist specifically to keep a runaway loop or abuse from becoming a real
  bill.
- **Model usage** is billed separately, by the provider you chose, or by
  Workers AI if you didn't bring a key. Workers AI itself: 10,000 Neurons a
  day free (resets daily at 00:00 UTC), then $0.011 per 1,000 Neurons -
  going over the free daily allocation needs the Workers Paid plan. Some
  frontier models need a paid billing method (Workers Paid or prepaid AI
  Gateway credits) even within the free allocation. See
  [Cloudflare's current Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)
  for per-model Neuron rates, since they vary by model and change over time.

These figures come from Cloudflare's own published pricing at the time this
page was written - check [Cloudflare's current Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)
before relying on them for a real budget, since Cloudflare's own rates can
change.

## Not yet supported

Slack over the Events API, a web UI, a model-written session title, live
sidebar updates over WebSocket, iris-cloud (multi-tenant hosting), and
R2-based file backup for files over the current size caps.
