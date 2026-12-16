---
title: Iris Lite - Files
description: Each conversation's workspace, its size caps, and uploading attachments.
---

# Files

Each conversation has its own workspace at `/workspace`, stored in the
conversation's own Durable Object, so deleting a conversation deletes its files.
The agent works on it with `read`, `write`, `edit`, `ls`, `grep` and `delete`.

- One file can be at most 25 MB, and all the files in a conversation at most
  100 MB. A write over a cap is refused, nothing changes, and the agent is told
  to delete what it no longer needs. When a write takes the workspace past 80%,
  the tool result says so.
- Nothing is deleted automatically: the agent frees space itself, and can save a
  summary to memory first.
- `POST /sessions/:id/attachments` (bearer token, raw body, `X-Filename` header)
  stores an upload under `/workspace/attachments` and returns its path. Send
  non-ASCII names percent-encoded (`r%C3%A9sum%C3%A9.pdf`). The name is cut to its
  base name, and an upload never overwrites an earlier one.
- Files stay in SQLite for now. Cloudflare's R2 mount is read-only, so files
  larger than the caps are not supported yet.
