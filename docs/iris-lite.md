---
title: Iris Lite
description: Iris running as a serverless Cloudflare Worker, with no server to manage.
---

# Iris Lite

Iris Lite is a second way to run Iris: instead of a server you keep running
yourself, it deploys to Cloudflare as a Worker and scales on its own.

It lives in `iris-lite/` in the `iris-core` repository, as its own package
(`@irisworks/iris-lite`) with its own CI job, separate from the self-hosted
`iris-runtime` product. It does not replace the self-hosted install.

This page will grow as each build milestone lands. For the full plan —
architecture, decisions, and the phased build order — see
[the Iris Lite architecture and build plan](https://github.com/irisworks/iris-core/blob/main/docs/plans/2026-12-10-iris-lite-architecture-and-build-plan.md)
on GitHub.

## Status

Skeleton stage: the package, its empty Worker, and the template end users
will deploy from all exist, with CI running against them. The Worker now
requires a bearer token (`Authorization: Bearer <IRIS_API_TOKEN>`) on every
route except `GET /health`. Every response carries an `X-Iris-Request-Id`
header (the one you send, if it is up to 64 letters, digits, `_` or `-`, or a
generated one); an unexpected error returns a
generic message with that id and the detail goes to the Worker's logs. No real
conversation, storage, or model logic yet — that starts with the Durable Object
work that follows.

The template is not deployable yet: it depends on `@irisworks/iris-lite`,
which is not published to npm, and the package itself is marked private
with no built output. Deploying it is a later milestone.
