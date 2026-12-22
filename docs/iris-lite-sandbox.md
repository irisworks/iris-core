---
title: Iris Lite - Shell sandbox
description: The optional bash tool, how to deploy it, what it can and cannot do, and what it costs.
---

# Shell sandbox

Iris Lite can give the agent a `bash` tool. It is off by default, and it needs a
different deploy configuration from the standard one.

## What it does

Each conversation runs commands in its own Cloudflare Linux container, with
outbound Internet disabled. The container does not share files with the
conversation workspace or receive Iris credentials. Its filesystem is separate
and may be lost when Cloudflare stops the container. Commands run for at most 30
seconds and return at most 32 KiB of output. A command over the cap is killed
the instant it goes over, so its output past that point was never read: the
tool result says exactly how many bytes and lines were kept (both real,
counted numbers), and says in the same sentence that the command's real total
size and line count are unknown. A reply quoting an exact total beyond those
kept counts is the agent inventing a figure, not reading one from the tool.
The operator constitution's rule 6 tells the agent to report a tool's result
exactly as it came back and never invent such a figure.

The included image provides Bash, Git, Python, curl and Node.js. The command
shell starts in `/workspace`, which belongs only to the container; it is not the
conversation's file workspace.

A command's exit code, timeout and output cap are reported as a normal tool
result either way. A genuine infrastructure failure (the container not
finishing its start before the first command, for example) is reported the
same way - a clear message the agent can read and answer about - not as a
silent failure.

The [command approval](iris-lite-telegram) policy applies first. Commands it
denies are refused, and commands that need confirmation wait for the owner's
reply in Telegram and run once the owner approves. Approval is available only in
the owner's private Telegram chat; in any other conversation those commands are
refused. That check is made fresh for every single command, in the policy's own
request path and again as a backstop right before the command would run, so a
confirm-class command can't slip through in a group or over the API. A short
watchdog gives every model request up to 90 seconds once it actually starts -
never while a message is only queued behind a pending approval, which can
genuinely wait up to 24 hours; if a request never finishes, the run is
stopped and the owner gets the same clear notice an unanswered run gives
elsewhere, instead of being left in silence.

## Turning it on

The standard `wrangler.jsonc` does not include the container, so a normal deploy
never builds the image and needs no paid plan. To turn the sandbox on, deploy
with the sandbox configuration instead:

```sh
npx wrangler deploy -c wrangler.sandbox.jsonc
```

The template ships the same file as `wrangler.sandbox.jsonc`. It adds the
container, sets `IRIS_SANDBOX_ENABLED` to `"true"`, and declares the Durable
Object classes with `exports` instead of `migrations`; Wrangler treats the two
as mutually exclusive. The Deploy button always uses the standard file, so it
cannot turn the sandbox on.

Moving an existing install to this file changes how its Durable Object classes
are declared. Try it on a throwaway deployment first, and keep the class names
unchanged.

## Cost and cleanup

The sandbox uses Cloudflare Containers, so a deployment that uses it needs a
Workers Paid plan. A running container is billed until it stops. Iris stops a
conversation's container after 10 minutes without a command; the next command
starts a fresh one. Local development with the container needs a Docker-compatible
engine to build and run the image.
