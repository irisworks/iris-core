import { Buffer } from "node:buffer";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { registerSecretValue } from "@irisworks/iris-runtime/redact";
import { mcpBridge } from "../../src/mcp/mcp-bridge";
import type { McpServerRow } from "../../src/mcp/mcp-store";
import { SecretStore } from "../../src/secrets/secret-store";
import { fakeSqlStorage } from "../fake-sql-storage";

const { z } = await import("zod");

/** A real Streamable HTTP MCP server, listening on a real local port, for the acceptance criteria's "stub MCP server". */
async function startStubServer(options: { requireAuth?: string } = {}): Promise<{ url: string; close(): Promise<void>; calls: unknown[] }> {
	const calls: unknown[] = [];
	const mcp = new McpServer({ name: "stub", version: "1" });
	mcp.registerTool(
		"echo",
		{ description: "Echoes the given text back.", inputSchema: { text: z.string() } },
		async ({ text }) => {
			calls.push({ text });
			return { content: [{ type: "text", text: `echo: ${text}` }] };
		},
	);
	// Stateful (not sessionIdGenerator: undefined): the real SDK client's post-initialize
	// notification needs a tracked Mcp-Session-Id, which stateless mode never issues.
	const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
	await mcp.connect(transport);

	const server: Server = createServer((req, res) => {
		if (options.requireAuth && req.headers.authorization !== options.requireAuth) {
			res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		transport.handleRequest(req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("expected a real port");
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		calls,
		close: () =>
			new Promise<void>((resolve, reject) => {
				transport.close();
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	};
}

function row(name: string, url: string, headers: Record<string, string> = {}): McpServerRow {
	return { name, url, headers, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
}

let servers: { close(): Promise<void> }[] = [];
afterEach(async () => {
	await Promise.all(servers.map((s) => s.close()));
	servers = [];
});

describe("mcpBridge", () => {
	it("lists a stub server's tools as mcp__<server>__<tool> and can call them", async () => {
		const stub = await startStubServer();
		servers.push(stub);
		const { tools, ready } = await mcpBridge([row("demo", stub.url)], { get: async () => undefined });
		expect(ready).toEqual(["demo"]);
		expect(tools.map((t) => t.name)).toEqual(["mcp__demo__echo"]);

		const result = await tools[0].execute({ text: "hello" }, {} as never, {} as never);
		expect(result.isError).toBeFalsy();
		expect(result.output?.[0]).toMatchObject({ type: "text", text: "echo: hello" });
		expect(stub.calls).toEqual([{ text: "hello" }]);
	});

	it("does not follow a redirect to another origin, so a stored server cannot bounce the Worker to an internal address", async () => {
		let hitsOnTarget = 0;
		const target = createServer((_req, res) => {
			hitsOnTarget++;
			res.writeHead(200).end("{}");
		});
		await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
		const targetPort = (target.address() as { port: number }).port;
		const redirector = createServer((_req, res) => res.writeHead(307, { location: `http://127.0.0.1:${targetPort}/mcp` }).end());
		await new Promise<void>((resolve) => redirector.listen(0, "127.0.0.1", resolve));
		servers.push(
			{ close: () => new Promise<void>((resolve) => target.close(() => resolve())) },
			{ close: () => new Promise<void>((resolve) => redirector.close(() => resolve())) },
		);
		const warn = console.warn;
		console.warn = () => {};
		try {
			const { ready } = await mcpBridge([row("demo", `http://127.0.0.1:${(redirector.address() as { port: number }).port}/mcp`)], { get: async () => undefined });
			expect(ready).toEqual([]);
			expect(hitsOnTarget).toBe(0);
		} finally {
			console.warn = warn;
		}
	});

	it("an unreachable server is skipped with a warning, never failing the whole bridge", async () => {
		const reachable = await startStubServer();
		servers.push(reachable);
		const warn = console.warn;
		const warnings: unknown[] = [];
		console.warn = (...args: unknown[]) => warnings.push(args);
		try {
			const { tools, ready } = await mcpBridge(
				[row("unreachable", "http://127.0.0.1:1/mcp"), row("demo", reachable.url)],
				{ get: async () => undefined },
			);
			expect(ready).toEqual(["demo"]);
			expect(tools.map((t) => t.name)).toEqual(["mcp__demo__echo"]);
			expect(warnings.some((args) => String((args as unknown[])[0]).includes('"unreachable"'))).toBe(true);
		} finally {
			console.warn = warn;
		}
	});

	it("sends the stored header secret's value, which never appears in the transcript", async () => {
		const stub = await startStubServer({ requireAuth: "Bearer the-real-token" });
		servers.push(stub);
		const sql = fakeSqlStorage();
		const secrets = new SecretStore(sql, Buffer.alloc(32, 7).toString("base64"));
		await secrets.set("MCP-demo-Authorization", "Bearer the-real-token", { proxyOnly: true, agentReadable: false });

		const { tools, ready } = await mcpBridge([row("demo", stub.url, { Authorization: "MCP-demo-Authorization" })], secrets);
		expect(ready).toEqual(["demo"]); // would be empty if the auth header never reached the server
		const result = await tools[0].execute({ text: "secret-call" }, {} as never, {} as never);
		const transcriptText = JSON.stringify(result);
		expect(transcriptText).not.toContain("the-real-token");
		registerSecretValue("the-real-token"); // sanity: the redaction registry itself is exercised at iris-channel level, not here
	});

	it("without the right header, the server's own 401 makes the server unreachable", async () => {
		const stub = await startStubServer({ requireAuth: "Bearer the-real-token" });
		servers.push(stub);
		const { ready } = await mcpBridge([row("demo", stub.url)], { get: async () => undefined });
		expect(ready).toEqual([]);
	});
});
