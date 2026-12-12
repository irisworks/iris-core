---
title: Iris Lite
description: Iris running as a serverless Cloudflare Worker, with no server to manage.
---

# Iris Lite

Iris Lite is a second way to run Iris: instead of a server you keep running
yourself, it deploys to Cloudflare as a Worker and scales on its own.

It lives in `iris-lite/` in the `iris-core` repository, as its own package
(`@iris-core/lite`) with its own CI job, separate from the self-hosted
`iris-runtime` product. It does not replace the self-hosted install.

This page will grow as each build milestone lands. For the full plan —
architecture, decisions, and the phased build order — see
`docs/plans/iris-lite-brief.md` in the repository.

## Status

Skeleton stage: the package, its empty Worker, and the template end users
will deploy from all exist, with CI running against them. No real
conversation, storage, or model logic yet — that starts with the Worker and
Durable Object work that follows.
