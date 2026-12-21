import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import { McpServerStore } from "../../src/mcp/mcp-store";
import worker from "../../src/router";
import { SecretStore } from "../../src/secrets/secret-store";
import { fakeSqlStorage } from "../fake-sql-storage";

function setup() {
	const sql = fakeSqlStorage();
	const servers = new McpServerStore(sql);
	const secrets = new SecretStore(sql, Buffer.alloc(32, 7).toString("base64"));
	const workspace = {
		listMcpServers: () => servers.list(),
		getMcpServer: (name: string) => servers.get(name),
		setMcpServer: (name: string, url: string, headers: Record<string, string>) => servers.set(name, url, headers),
		deleteMcpServer: (name: string) => {
			const row = servers.get(name);
			if (!row) return false;
			for (const secretName of Object.values(row.headers)) secrets.delete(secretName);
			return servers.delete(name);
		},
		setSecret: (n: string, v: string, o: never) => secrets.set(n, v, o),
		getSecret: (n: string) => secrets.get(n),
		deleteSecret: (n: string) => secrets.delete(n),
		listSecrets: () => secrets.list(),
	};
	const env = { IRIS_API_TOKEN: "tok", IRIS_WORKSPACE: { getByName: () => workspace } } as unknown as Env;
	const call = (method: string, path: string, body?: unknown, auth = "Bearer tok") =>
		worker.fetch(new Request(`https://x.test${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { Authorization: auth } }), env);
	return { call, servers, secrets };
}

describe("/mcp/servers", () => {
	it("needs the bearer token", async () => {
		expect((await setup().call("GET", "/mcp/servers", undefined, "Bearer no")).status).toBe(401);
	});

	it("PUT stores the url and header names, never a header's value", async () => {
		const { call, secrets } = setup();
		const res = await call("PUT", "/mcp/servers/demo", { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer real-secret-token" } });
		expect(res.status).toBe(201);
		const list = await (await call("GET", "/mcp/servers")).json();
		expect(list).toEqual({ servers: [{ name: "demo", url: "https://mcp.example.com/mcp", headerNames: ["Authorization"], createdAt: expect.any(String), updatedAt: expect.any(String) }] });
		expect(JSON.stringify(list)).not.toContain("real-secret-token");
		// The value really is stored, just under a secret name, not in the server row.
		const secretRows = await secrets.list();
		expect(secretRows).toHaveLength(1);
		expect(await secrets.get(secretRows[0].name)).toBe("Bearer real-secret-token");
	});

	it("rejects a stdio-style URL plainly", async () => {
		const { call } = setup();
		const res = await call("PUT", "/mcp/servers/demo", { url: "stdio:///usr/bin/my-server" });
		expect(res.status).toBe(400);
		expect(await res.text()).toMatch(/stdio/i);
	});

	it("rejects a url on a loopback, private, link-local or internal host", async () => {
		const { call } = setup();
		for (const url of ["http://127.0.0.1", "http://169.254.169.254", "http://10.0.0.1/mcp", "https://localhost/mcp", "https://mcp.internal/mcp"]) {
			const res = await call("PUT", "/mcp/servers/demo", { url });
			expect(res.status).toBe(400);
			expect(await res.text()).toMatch(/public host/);
		}
	});

	it("sends headers only to an https url, but still accepts plain http without headers", async () => {
		const { call } = setup();
		const refused = await call("PUT", "/mcp/servers/demo", { url: "http://mcp.example.com/mcp", headers: { Authorization: "Bearer t" } });
		expect(refused.status).toBe(400);
		expect(await refused.text()).toMatch(/https/);
		expect((await call("PUT", "/mcp/servers/demo", { url: "http://mcp.example.com/mcp" })).status).toBe(201);
		expect((await call("PUT", "/mcp/servers/demo", { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer t" } })).status).toBe(201);
	});

	it("rejects a missing or invalid url, and bad header shapes", async () => {
		const { call } = setup();
		expect((await call("PUT", "/mcp/servers/demo", {})).status).toBe(400);
		expect((await call("PUT", "/mcp/servers/demo", { url: "not a url" })).status).toBe(400);
		expect((await call("PUT", "/mcp/servers/demo", { url: "https://x.test/mcp", headers: "nope" })).status).toBe(400);
		expect((await call("PUT", "/mcp/servers/demo", { url: "https://x.test/mcp", headers: { Authorization: 123 } })).status).toBe(400);
		expect((await call("PUT", "/mcp/servers/bad name", { url: "https://x.test/mcp" })).status).toBe(400);
	});

	it("re-PUT with a dropped header removes its now-orphaned secret", async () => {
		const { call, secrets } = setup();
		await call("PUT", "/mcp/servers/demo", { url: "https://x.test/mcp", headers: { Authorization: "a", "X-Extra": "b" } });
		expect(await secrets.list()).toHaveLength(2);
		await call("PUT", "/mcp/servers/demo", { url: "https://x.test/mcp", headers: { Authorization: "a2" } });
		const rows = await secrets.list();
		expect(rows).toHaveLength(1);
		expect(await secrets.get(rows[0].name)).toBe("a2");
	});

	it("DELETE removes the server and its header secrets; 404s once gone", async () => {
		const { call, secrets } = setup();
		await call("PUT", "/mcp/servers/demo", { url: "https://x.test/mcp", headers: { Authorization: "a" } });
		expect((await call("DELETE", "/mcp/servers/demo")).status).toBe(200);
		expect(await secrets.list()).toHaveLength(0);
		expect((await call("DELETE", "/mcp/servers/demo")).status).toBe(404);
	});

	it("405s on an unsupported method", async () => {
		const { call } = setup();
		expect((await call("POST", "/mcp/servers/demo")).status).toBe(405);
		expect((await call("POST", "/mcp/servers")).status).toBe(405);
	});
});
