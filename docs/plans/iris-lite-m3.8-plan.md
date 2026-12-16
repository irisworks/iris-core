# M3.8: MCP over Streamable HTTP

IRIS-265. Built solo, directly (no subagent).

## Scope

1. A bridge from a connected MCP server's tools to Pi tools, named
   `mcp__<server>__<tool>`, discovered when a turn starts (not baked into
   the deploy).
2. `PUT /mcp/servers/:name` (`{ url, headers? }`), `GET /mcp/servers`,
   `DELETE /mcp/servers/:name`. Header values stored as encrypted secrets,
   referenced by name, never in a plain table.
3. stdio is rejected with a clear API error.
4. MCP tools are `replay: "unsafe"`.
5. Results are clipped and redacted (M2.9's mechanism).
6. `requires: mcp:<server>` (M3.5) is true only when that server is
   configured and was reachable this wake.
7. Tests against a real stub Streamable HTTP MCP server (Node's own
   `http.createServer` plus the MCP SDK's `McpServer`/
   `StreamableHTTPServerTransport` - these are plain-Node unit tests, not
   the Miniflare suite, so a real local HTTP server is a normal test
   fixture here, same as `test/install.test.ts` and others already do).

## A real deviation from the ticket's literal wording, and why

The ticket and the architecture plan both say "a small bridge from the
Agents SDK's `MCPClientManager`". Reading `agents/mcp/client`'s actual
behavior changed that:

- `MCPClientManager` is a `LifecycleCapability` meant to be installed with
  `Lifecycle.install(this).use(this.mcp)` on a Durable Object (its own
  docs show exactly this). Once installed, `registerServer()` **persists
  the server's config, including `transport.headers`, as plain text in
  the object's own SQLite** - by design, so a restored connection after
  hibernation still has them. Per the agents package's own docs:
  "They are stored as plain text in the Durable Object's SQLite storage."
- That is the opposite of requirement 2: a bearer token must live only as
  an encrypted secret in `IrisWorkspace`, referenced by name.
- `StreamableHTTPClientTransportOptions` also accepts a custom `fetch`
  function, which is not something the manager's own persistence can
  serialize - so even routing the real secret through a custom `fetch`
  instead of `transport.headers` would silently stop working the moment a
  restored connection replayed only the persisted (header-free) config
  without my closure.

So this ticket builds the bridge directly on the MCP SDK's own `Client` +
`StreamableHTTPClientTransport` (`@modelcontextprotocol/sdk`, the same
package `agents/mcp/client` itself depends on) instead of
`MCPClientManager`:

- Server config (`url`, the *names* of its header secrets) lives in
  `IrisWorkspace`, next to secrets and sessions - the same place every
  other piece of Lite's config already lives.
- Each wake, for each configured server: decrypt its header secret values
  from the workspace's existing `SecretStore` (`registerSecretValue()`'d
  for redaction, exactly like `service_fetch`), build a `fetch` closure
  that injects them, connect, and list tools. Nothing is ever persisted
  outside the workspace's own encrypted store.
- A server that fails to connect or discover is skipped with a logged
  warning; the turn proceeds with whatever other tools exist.

This keeps every other acceptance criterion (`mcp__<server>__<tool>`
naming, replay-unsafe, redaction, stdio rejected, `requires: mcp:<server>`)
exactly as specified - it only changes which library class does the
actual connecting.

## Files

- `src/mcp-store.ts` - server config storage (url + header secret names),
  on the workspace's own SQLite, mirroring `Schedules`/`SecretStore`.
- `src/iris-workspace.ts` - RPC surface: `listMcpServers`, `getMcpServer`,
  `setMcpServer`, `deleteMcpServer`.
- `src/mcp-routes.ts` - the three routes.
- `src/mcp-bridge.ts` - connects configured servers and returns
  `{ tools, ready }` (tools: Pi `ToolRegistration[]`; ready: server names
  that discovered successfully, for `requires: mcp:<server>`).
- `src/skills/capabilities.ts` / `index.ts` - `detectCapabilities` takes
  the ready server names too.
- `src/iris-extension.ts`, `src/iris-channel.ts` - wiring, matching the
  `fileTools`/`browserTool` pattern already there.
- `src/router.ts` - the new routes.
- `test/mcp-bridge.test.ts`, `test/mcp-routes.test.ts` - the acceptance
  criteria, against a real stub server.

## Not performed live

No real third-party MCP server was reachable to test against (only the
stub built for this ticket). The bridge's HTTP behavior (Streamable HTTP
framing, headers, timeouts) is exercised against a real
`StreamableHTTPServerTransport` from the same SDK the client uses, which
is the strongest test available without a live external server.
