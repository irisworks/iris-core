---
title: Iris Lite
description: Iris running as a serverless Cloudflare Worker, with no server to manage.
---

# Iris Lite

Iris Lite is a second way to run Iris: instead of a server you keep running
yourself, it deploys to Cloudflare as a Worker and scales on its own. It is a
separate product (`@irisworks/iris-lite`) from the self-hosted `iris-runtime`
and does not replace it.

**New here? Start with [Installing Iris Lite](iris-lite-install)** - it
covers both ways to go from a Cloudflare account to a claimed Telegram bot,
with or without a terminal. [Configuration](iris-lite-configuration) lists
every variable and secret, and [Upgrading](iris-lite-upgrading) covers moving
to a newer release.

## Features

- [Sessions API](iris-lite-sessions) - creating, messaging, streaming and
  deleting conversations over HTTP.
- [Prompt and memory](iris-lite-memory) - what the model is told, and its
  three memory layers.
- [Files](iris-lite-files) - each conversation's workspace and its size caps.
- [Models](iris-lite-models) - bring your own key, or the no-key Workers AI
  option.
- [Schedules](iris-lite-schedules) - reminders and recurring events.
- [Telegram](iris-lite-telegram) - claiming the bot and how it answers.
- [Secrets](iris-lite-secrets) - encrypted user secrets the agent can use
  without seeing.
- [Shell sandbox](iris-lite-sandbox) - the optional `bash` tool in an isolated
  container.
- [Run code](iris-lite-run-code) - JavaScript the agent writes, run in a separate
  locked-down Worker.
- [Tracing (Langfuse)](iris-lite-langfuse) - one trace per turn, same shape
  as the self-hosted runtime's.

- [Troubleshooting](iris-lite-troubleshooting) - real failures, and what
  they look like from the outside.
- [Costs](iris-lite-costs) - what it needs on Cloudflare, and roughly what
  that costs.

## Status

The Worker and its conversation and workspace objects work end to end: the
sessions API, real models, encrypted secrets, memory and file tools, Langfuse
tracing, a Telegram bot you can claim (with replies and files), secrets with
`service_fetch` and the dedicated `github`/`send_email`/`search_web`/`transcribe_audio`
tools, and schedules. The package is published-ready
(`@irisworks/iris-lite`, built `dist`, a manual-only publish workflow) and the
template deploys from a packed tarball in CI; a real npm publish still needs
an npmjs.com account step (a second owner and 2FA on the `@irisworks` scope)
that hasn't happened yet. The Deploy button's no-terminal claim page is built
and working - see [Installing](iris-lite-install) and
[the Deploy button](iris-lite-deploy-button). See
[Costs](iris-lite-costs#not-yet-supported) for what's intentionally out of
scope for now.

For the full architecture - decisions, and the phased build order - see
[the Iris Lite architecture and build plan](https://github.com/irisworks/iris-core/blob/main/docs/plans/2026-12-10-iris-lite-architecture-and-build-plan.md)
on GitHub.
