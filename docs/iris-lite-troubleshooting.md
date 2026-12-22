---
title: Iris Lite - Troubleshooting
description: Real failures seen while building Iris Lite, and what they look like from the outside.
---

# Troubleshooting

Start with `GET /setup/status` (bearer token) - it reports what's configured
and what isn't in one call. See [Configuration](iris-lite-configuration) for
every variable it reflects.

## A turn fails with `model_key_missing`

`status.model.keySource` is `"missing"`. `IRIS_MODEL_PROVIDER` is `anthropic`
or `openai` (or unset, which defaults to `anthropic`) and no key was found -
neither `IRIS_MODEL_API_KEY` nor one set through `PUT /config/model`. Set one,
or switch to `workers-ai`, which needs no key. See [Models](iris-lite-models).
This is deliberate: a missing key never silently falls back to a different
provider.

## A secret won't decrypt (`secrets.undecryptable > 0`)

`IRIS_ENCRYPTION_KEY` changed since that secret was written - maybe a typo
when setting it the second time, or a redeploy that picked up the wrong
value. There is no rotation: re-enter the affected secrets with
`PUT /secrets/:name` (or `PUT /config/model` for the model key). See
[Secrets](iris-lite-secrets).

## Telegram never answers

Check `status.telegram` in order:

- `tokenSet: false` - `TELEGRAM_BOT_TOKEN` isn't set. Set it, then claim.
- `tokenSet: true, webhookSet: false` - the webhook was never registered.
  Call `POST /telegram/claim` (see [Telegram](iris-lite-telegram)) - it
  registers the webhook as part of claiming.
- `webhookSet: true, owner: "unclaimed"` - the webhook is registered but
  nobody has claimed the bot yet. Open the `t.me` link `POST /telegram/claim`
  returned and press Start.
- Everything above is fine, but a specific chat gets no reply - only the
  claimed owner is answered. Every other chat, and every chat before the bot
  is claimed, gets silence by design (the route still answers Telegram with
  200, so it doesn't retry forever).
- The owner gets "I could not finish that. Please try again.": the model's final message had no
  text. The Worker log has `telegram answer <n> had no text or was cut short (stopReason=... parts=...)`;
  `length` means the model hit its output limit before writing any visible text (all of it spent
  on hidden reasoning). `POST /sessions/:id/message` and a polled operation get the same fallback
  text for a `"done"` operation with no text, instead of a bare empty string (IRIS-347).
- A reply ends with `[cut short - reached the output limit]`: the model wrote real text, but hit
  its own output-token limit before finishing (IRIS-326) - the same `stopReason=length` as above,
  just with some visible text already written. The Workers AI lane now asks for a generous limit
  (16,384 tokens, matching the direct lane) specifically so this is rare; it can still happen on a
  genuinely very long answer. The Worker log has the same `had no text or was cut short` line.
  This notice is Telegram-only for now - the HTTP API surface (`POST /sessions/:id/message`, a
  polled operation) does not yet carry the stop reason through to append it there, only the
  empty-answer fallback above.
- The owner gets "I couldn't get an answer from the model...": the turn failed outright - a
  missing/bad model key, an unrecognized model id, or the provider itself rejecting the request
  (IRIS-329). The Worker log has `telegram operation <id> failed (<reason>: <detail>)` with the
  real reason, including the provider's own error text when there is one; the same `detail` is on
  `POST /sessions/:id/message`'s and a polled operation's response, and on the stream's `failed`
  status event - never just the bare `model_error`/`model_key_missing` category.
- A rejected message (for example a strongly-worded prompt injection the provider's own content
  filter refuses) can leave the *conversation* stuck: the rejected input stays in the history, so
  the next message fails the same way. `POST /sessions/:id/reset` starts a fresh context and
  recovers it.

## A conversation never answers (not a Telegram problem)

- Check the Worker's logs for the request id in the response's
  `X-Iris-Request-Id` header (or the `error.message`, which is generic on
  purpose - the detail is in the logs, not the response). Workers Logs are
  off by default (see [Configuration](iris-lite-configuration)) - for a quick
  look without turning anything on, run `wrangler tail <worker name>` and
  reproduce the failing request while it's connected.
- A long-running turn with `wait: false` still shows as `pending` on
  `GET /sessions/:id/operations/:opId` until it settles - that's normal, not
  stuck. A truly stuck turn can be stopped with `POST /sessions/:id/stop`.
