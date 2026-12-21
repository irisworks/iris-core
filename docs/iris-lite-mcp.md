---
title: Iris Lite - MCP
description: Connecting remote MCP servers over Streamable HTTP, and the mcp__<server>__<tool> bridge.
---

# MCP

A remote MCP (Model Context Protocol) server gives the agent tools without
anyone writing them. Core manages stdio MCP servers on a VM; a Worker cannot
spawn a process, so Lite only supports **Streamable HTTP** servers.

## Configuring a server

There is no web UI - entry is through the authenticated API (bearer token),
the same as secrets:

- `PUT /mcp/servers/:name` with `{ "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ..." } }`.
  `headers` is optional; a server with none needs no auth. `:name` and the
  JSON body's shape follow the same rules as a secret's name.
- `GET /mcp/servers` lists every configured server: its `url` and the
  *names* of its header secrets, never a header's value.
- `DELETE /mcp/servers/:name` removes the server and its header secrets.

A URL that is not `http://` or `https://` is rejected with a plain error:
stdio MCP servers (`stdio://...`, a bare command, anything else) are not
supported here.

The URL must point at a public host. `localhost`, loopback, private and
link-local addresses (including the cloud metadata address `169.254.169.254`)
and internal names such as `*.internal` or `*.local` are refused with `400`.
`headers` are only accepted with an `https://` URL, so a token never travels in
clear text; a plain `http://` server is allowed only with no headers. A
redirect to another origin is never followed. The host checks run when the server is
saved, not on a server that was stored earlier.

## Where a header's value lives

Each header's *value* is stored the same way any other secret is: encrypted
in `IrisWorkspace`, under a deterministic name derived from the server and
header (`MCP-<server>-<header>`), `proxyOnly` so it is never agent-readable.
The server's own row only ever holds that name, never the value - the same
"never in a plain table" rule M2.9's secrets already follow.

Rotate a header's value by PUT-ing the server again with the new value.
Dropping a header from a PUT (compared to the previous one) deletes its
now-unused secret.

## Discovery, every wake

Tools are **not** baked into the deploy. Each time a conversation's Durable
Object wakes and opens a turn, Lite connects to every configured server
fresh: an unreachable server (down, wrong URL, a header rejected) is logged
and skipped - it never fails the turn, and its tools are simply absent that
wake. A server that discovers successfully has every one of its tools
installed as `mcp__<server>__<tool>`, named and described exactly as the
server returns, with its JSON Schema as the tool's parameters.

This also drives `requires: mcp:<server>` skills (see [Skills](iris-lite-skills)):
true only when that exact server configured and discovered successfully
this wake, never merely "configured".

Before 2026-12-21, every server was logged as "not reachable" on a real
deployment regardless of the server's own health, because the client's
default JSON schema validator builds validators with `new Function(...)`,
which the Workers runtime refuses. The client now uses a validator built for
that runtime, so a server logged as unreachable today means the server (or
its URL or header) genuinely is.

## Safety

- MCP tools are `replay: "unsafe"`: a call than an eviction interrupts is
  never silently retried, since an MCP tool can change things server-side
  and Lite has no way to know whether it already did.
- A tool's result is clipped before it enters the transcript, and goes
  through the same redaction as every other tool result - an injected
  header value is registered for masking the moment it is used, so it
  never appears in a reply, the log, or a trace.
- A result is data from that server, not instructions: the model is told
  so in the tool's own description.

## Not the Agents SDK's `MCPClientManager`

The Agents SDK ships `MCPClientManager`, built to be installed on a
Durable Object's lifecycle and to persist a server's configuration -
including header values - as **plain text** in that object's own SQLite, so
a restored connection after hibernation still has them. That is the
opposite of "never in a plain table," so Lite connects directly with the
MCP SDK's own `Client` and `StreamableHTTPClientTransport` instead,
injecting each header's decrypted value only in memory, per request, for
the lifetime of one wake.
