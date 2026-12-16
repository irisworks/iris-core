---
title: Iris Lite - Schedules
description: Reminders and recurring events, fired by one alarm per conversation.
---

# Schedules

Reminders and recurring events live in the workspace object, fired by one alarm that
is always set to the earliest due event. They have core's three types:

- `immediate`: delivered as soon as it is added.
- `one-shot`: delivered at an ISO 8601 time with an offset, such as
  `2026-07-20T17:00:00+05:30`.
- `periodic`: a standard 5-field cron and an IANA timezone (for example
  `0 9 * * 1-5` in `Asia/Kolkata`). Clock changes are followed, so 09:00 stays 09:00.

A fired event arrives in its conversation as a message, `[EVENT:<id>:<type>:<info>] <text>`,
as it does in the self-hosted runtime. The same event is never delivered twice, even if the
alarm is retried. If the Worker was down when an event was due, a one-shot fires late and a
periodic event fires once, then waits for its next future tick.

- A delivery that fails is tried again after 30 seconds, then 1 minute, 2 minutes and so on
  (at most an hour apart), and is given up on after 8 tries. A periodic event then moves
  on to its next tick.
- A conversation holds at most 100 events, and an event's text is at most 4000 characters.
- Core's `runAsTask` flag is not supported and is ignored.
- Deleting a conversation (`DELETE /sessions/:id`) removes its events too, so a deleted
  conversation is not revived by a later one.

Two ways to add an event:

- **The agent's `schedule` tool.** `create` takes `text` and either `at` (once, ISO 8601 with
  an offset) or `cron` (repeating, with `timezone`, UTC by default), `list` shows this
  conversation's events, and `cancel` takes an `id` from the list. The agent cannot see
  another conversation's events. The system prompt has no clock, so `list` and `create`
  report the current time, and the agent calls `list` before working out an `at`. Write the
  text as an instruction to the future self: it arrives as a message. The agent cannot
  schedule something that repeats more often than every 5 minutes.
- **`POST /event`** (bearer token) takes core's event shape as JSON, `immediate` included:

  ```json
  { "type": "periodic", "channelId": "<conversation>", "text": "post the standup reminder",
    "schedule": "0 9 * * 1-5", "timezone": "Asia/Kolkata" }
  ```

  It answers `201` with the new event's `id`, or `400` with the reason. A `one-shot` event
  takes `at`, and an `immediate` event needs only `type`, `channelId` and `text`. There is
  no minimum interval on this route, and it does not check that the conversation exists:
  an event for an unknown `channelId` starts a new, empty conversation when it fires.
