---
title: Iris Lite - Prompt and memory
description: What the model is told each turn, and the three memory layers it can read and write.
---

# Prompt and memory

Each conversation runs the `iris` extension, which builds the system prompt
from sections. The text of every section is the same for the same state (no
timestamps, no random ids), so a section that has not changed adds nothing to
the conversation.

- `constitution`: who Iris is and its rules, written for a Worker with no shell
  and no local disk. Setting `constitution_override` in the workspace settings
  replaces it; a blank value means "not set".
- `channel`: formatting rules for where the chat happens. Telegram conversations
  get Telegram's rules; others get a short API default.
- `memory`: the agent's persistent notes, in three layers (below).
- `skills`: the name and one-line description of each skill available on this
  deploy (see [Skills](iris-lite-skills)).

## Memory layers

- **Global** memory is shared by every conversation.
- **Chat** memory belongs to one conversation.
- **User** memory belongs to one user (a Telegram conversation uses the
  owner's; a conversation with no user has no user layer).

The agent changes them only with the `memory` tool. Each layer holds at most
8 KB, and a write over that is refused with a message telling the agent to
rewrite the layer shorter. Memory survives a reset of the conversation;
deleting the conversation deletes its chat memory.
