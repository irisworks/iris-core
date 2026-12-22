---
title: Iris Lite - Telegram
description: Claiming the bot, how messages are routed, and what replies look like.
---

# Telegram

Telegram pushes each message to `POST /telegram/webhook`. Cloudflare starts the Worker for it,
and an idle chat's conversation object sleeps until its next message, so the first message after
a long quiet may take a moment longer. The conversation sends its own reply, so it still goes out after a restart.

- **Only Telegram can post.** The route needs the `X-Telegram-Bot-Api-Secret-Token` header to match
  the webhook secret, stored as the encrypted secret `TELEGRAM-WEBHOOK-SECRET` (the setup call
  that registers the webhook sets it). With no secret stored, every request is rejected.
- **Only the owner is answered.** The owner is the `telegram_owner` setting
  (`{ "userId": 123, "chatId": 123 }`), and a message counts when it is from that user, in a private
  chat, a group or a topic. Anyone else, and every chat before the bot is claimed, gets no answer
  and no reply: the route still returns 200, so Telegram does not send it again.
- **Claiming the bot.** With `TELEGRAM_BOT_TOKEN` set, call `POST /telegram/claim` (bearer token).
  The Worker registers its own `/telegram/webhook` with Telegram (calling it again re-registers) and
  answers `{ "link": "https://t.me/<bot>?start=<token>" }`. Open the link and press Start: the first
  private chat to send a valid, unused token within 10 minutes becomes the owner and gets a short
  confirmation. A used or expired token does nothing, silently. The call answers 409 while the bot is
  claimed. `DELETE /telegram/claim` unclaims it so a new link can claim again; the webhook stays registered with Telegram. If you swap `TELEGRAM_BOT_TOKEN` for another bot's, the next claim call forgets the old owner. See [Installing Iris Lite](iris-lite-install) for how the install script or the Deploy button drive this.
- **Checking setup.** `GET /setup/status` (bearer token) answers
  `{ version, latestVersion, model: { provider, keySource }, telegram: { tokenSet, webhookSet, owner }, secrets: { undecryptable } }`.
  `keySource` is `env`, `api` (a stored `IRIS_MODEL_API_KEY` secret) or `missing`; `owner` is `claimed` or
  `unclaimed`.
- **One conversation per chat.** A private chat is `tg-<chatId>`, a group or supergroup with a
  negative id is `tg-n<number>`, and each forum topic adds `-<topic>`. It is registered as a
  session, so it appears in `GET /sessions` and `DELETE /sessions/:id` removes it.
- **Retries are safe.** Telegram's `update_id` is the operation id, so the same update sent twice
  is stored once. If the conversation cannot be reached, the route answers 500 and Telegram
  sends the update again.
- **Replies.** The answer is sent with the bot token (`TELEGRAM_BOT_TOKEN`) as formatted HTML, split into
  several messages if it is long, in order. The chat shows "typing" while the agent works. The bot token and any secret
  the agent has used are masked in every message sent. A send that fails with 429 or a server error is retried
  with a delay; any other error is logged and dropped. Delivery is at-least-once: after a crash an answer
  can arrive twice, but is not lost. If the model's final message has no text (for example it ended on a
  tool call), the chat gets "I could not finish that. Please try again." instead of silence, and the Worker
  log gets a line `telegram answer <n> had no text (stopReason=... parts=...)`. A run that fails
  outright (the model errors) still sends nothing; see [Troubleshooting](iris-lite-troubleshooting).
- **Commands.** `/reset` starts a new conversation, `/stop` stops the running work and `/compact`
  summarises the history. The model never sees them. A message sent while the agent is working joins
  that work after its current tool step.
- **Files.** A document, photo (the largest size), voice note, audio or video is downloaded by the
  conversation itself and saved under `/workspace/attachments`, with the same names and size limits
  as `POST /sessions/:id/attachments` (see [Files](iris-lite-files)). The agent gets a line with the
  file's name, type, size and path, then the caption. Voice notes are saved as files. Telegram only
  lets bots download files up to 20 MB, so a larger file (or one over the workspace limits, or that
  fails to download) gets a short reply in the chat and nothing is sent to the agent. This needs
  `TELEGRAM_BOT_TOKEN`.

## Command approvals

Each approval prompt has **Approve** and **Deny** buttons; replying `yes` or `no` to it still works.
The buttons need the webhook registered with `callback_query`. A bot claimed before this change must be
claimed again (`DELETE /telegram/claim`, then `POST /telegram/claim`).

When a bash tool is available, Iris Lite applies the shared command policy before it runs a
command. Requests to read secret files or cloud metadata are denied. Destructive commands that
match the confirmation rules pause until the owner responds in Telegram. The bot token must be
configured so Iris can send the approval prompt. Prompts are sent only in the owner's private
chat, not in groups:

- Iris sends the command preview and the reason to the conversation. Commands too long to display
  are refused rather than shown incompletely. Stored secret values are redacted from the preview.
- Reply directly to the approval prompt with standalone `yes` or `approve` to approve, or `no` or
  `deny` to deny. Other messages and unthreaded replies do not approve the command.
- Only one command can wait for approval in a conversation. The request expires after 24 hours;
  a timeout or denial leaves the command unexecuted.

This pattern-based policy is an accidental-use guard, not a security boundary. It applies to the
`bash` tool; see [Shell sandbox](iris-lite-sandbox), which is off by default.

### Browser steps

The `browser` tool uses the same approval. Before it runs the JavaScript the agent wrote, Iris
checks the code text. If the code enters a password, enters a one-time code (OTP or 2FA), or
confirms an order ("Place order", "Confirm purchase", "Buy now"), it pauses and asks the owner in
Telegram, exactly like a risky command. The prompt leads with Iris's own one-line description of the step (the code's `// Step:` comment)
and the reason, with the code collapsed below (tap to expand). Long code is cut after
1,000 characters, and the part that triggered the check is added below, so you always see it. The code is shown as
written, so a value typed into it, such as a password or OTP you gave Iris, appears in the chat. Everything else, such as browsing, reading pages and screenshots, runs without asking.

- Approval works only in the owner's private chat. In any other conversation a step like this is
  refused with a clear message instead of running.
- The check reads the code, not the page. A field the code never names (`#f2` instead of
  `#otp-input`) is not caught, and code that only mentions a "forgot password" link is asked
  about. It never blocks outright; the owner decides.
- Credit card entry is not handled specially.
