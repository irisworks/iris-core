// Proves the real MCP client (src/mcp/mcp-bridge.ts) actually discovers and calls a real external MCP server's
// tools, in real workerd - the thing IRIS-301's QA checklist calls for and the thing IRIS-335 broke. The plain-Node
// test/mcp/mcp-bridge.test.ts cannot catch IRIS-335: that bug was the SDK's default JSON-schema validator calling
// `new Function(...)`, which only the real Workers runtime (workerd) refuses ("Code generation from strings
// disallowed"); Node has no such restriction, so a Node-only test passes whether or not the fix is in place.
//
// A real, protocol-compliant MCP server runs in this same process on a loopback port (the SDK's own
// StreamableHTTPServerTransport, stateless mode), and a minimal workerd Worker (entry-mcp.ts) wraps the
// production mcp-bridge.ts code - not a hand-rolled stand-in for it - and talks to that server over a real
// HTTP connection. `PUT /mcp/servers`'s own public-host check (src/http/public-host.ts) is deliberately not in
// this path: it exists specifically to reject a loopback test server like this one at the HTTP route, which
// is itself tested in test/mcp/mcp-routes.test.ts; this test instead drives mcp-bridge.ts directly, matching
// how src/agent/iris-channel.ts calls it on every real wake.
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as esbuild from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

const here = fileURLToPath(new URL(".", import.meta.url));
const TOKEN = "demo-mcp-token";

/** A real MCP server (SDK server-side transport, stateless mode) on a loopback port, guarded by a bearer token. */
function startDemoServer(): Promise<{ url: string; server: Server; calls: string[] }> {
	const calls: string[] = [];
	return new Promise((resolve) => {
		const server = createServer(async (req, res) => {
			if (req.headers.authorization !== `Bearer ${TOKEN}`) {
				res.writeHead(401).end("unauthorized");
				return;
			}
			calls.push(req.method ?? "");
			const mcpServer = new McpServer({ name: "demo", version: "1.0.0" });
			mcpServer.registerTool(
				"echo",
				{ description: "Echoes the given text back, prefixed with 'echo: '.", inputSchema: { text: z.string() } },
				async ({ text }) => ({ content: [{ type: "text", text: `echo: ${text}` }] }),
			);
			const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
			res.on("close", () => transport.close());
			await mcpServer.connect(transport);

			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk as Buffer);
			const raw = Buffer.concat(chunks).toString("utf8");
			const parsedBody = raw ? JSON.parse(raw) : undefined;
			await transport.handleRequest(req, res, parsedBody);
		});
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			resolve({ url: `http://127.0.0.1:${port}/mcp`, server, calls });
		});
	});
}

describe("mcp-bridge, against a real MCP server, in workerd", () => {
	let mf: Miniflare;
	let demo: { url: string; server: Server; calls: string[] };

	beforeAll(async () => {
		const built = await esbuild.build({
			entryPoints: [`${here}entry-mcp.ts`],
			bundle: true,
			write: false,
			format: "esm",
			platform: "browser",
			conditions: ["workerd", "worker"],
			external: ["cloudflare:*", "node:*"],
		});
		mf = new Miniflare({
			modules: [{ type: "ESModule", path: "mcp.mjs", contents: built.outputFiles[0].text }],
			compatibilityDate: "2026-08-06",
			compatibilityFlags: ["nodejs_compat"],
		});
	});
	afterAll(() => mf?.dispose());
	afterEach(() => demo?.server.close());

	function row(url: string, headers: Record<string, string> = {}) {
		return { name: "demo", url, headers, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
	}

	async function run(body: unknown) {
		const response = await mf.dispatchFetch("http://localhost/", { method: "POST", body: JSON.stringify(body) });
		expect(response.status).toBe(200);
		return response.json() as Promise<{ ready: string[]; toolNames: string[]; callResult?: { output?: { type: string; text: string }[]; isError?: boolean } }>;
	}

	it("discovers a real server's tools (the real CfWorkerJsonSchemaValidator path, the thing IRIS-335 broke)", async () => {
		demo = await startDemoServer();
		const out = await run({ servers: [row(demo.url, { Authorization: "the-auth-header-secret" })], secrets: { "the-auth-header-secret": `Bearer ${TOKEN}` } });
		expect(out.ready).toEqual(["demo"]);
		expect(out.toolNames).toEqual(["mcp__demo__echo"]);
	});

	it("calls a tool on the real server and gets its real result back", async () => {
		demo = await startDemoServer();
		const out = await run({
			servers: [row(demo.url, { Authorization: "the-auth-header-secret" })],
			secrets: { "the-auth-header-secret": `Bearer ${TOKEN}` },
			call: { tool: "mcp__demo__echo", args: { text: "hello mcp" } },
		});
		expect(out.callResult?.isError).toBe(false);
		expect(out.callResult?.output?.[0]?.text).toBe("echo: hello mcp");
		expect(demo.calls.length).toBeGreaterThan(0);
	});

	it("skips a server with the wrong header value instead of failing: no tools, no throw", async () => {
		demo = await startDemoServer();
		const out = await run({ servers: [row(demo.url, { Authorization: "the-auth-header-secret" })], secrets: { "the-auth-header-secret": "Bearer wrong-token" } });
		expect(out.ready).toEqual([]);
		expect(out.toolNames).toEqual([]);
	});

	it("skips an unreachable server instead of failing", async () => {
		const out = await run({ servers: [row("http://127.0.0.1:1/mcp")] });
		expect(out.ready).toEqual([]);
		expect(out.toolNames).toEqual([]);
	});
});
