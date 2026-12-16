import { describe, expect, it } from "vitest";
import { McpServerStore, mcpHeaderSecretName } from "../../src/mcp/mcp-store";
import { fakeSqlStorage } from "../fake-sql-storage";

describe("McpServerStore", () => {
	it("stores and retrieves url and header secret names, never a header value", () => {
		const store = new McpServerStore(fakeSqlStorage());
		store.set("demo", "https://mcp.example.com/mcp", { Authorization: "MCP-demo-Authorization" });
		expect(store.get("demo")).toMatchObject({ name: "demo", url: "https://mcp.example.com/mcp", headers: { Authorization: "MCP-demo-Authorization" } });
	});

	it("lists in name order and returns undefined for an unknown server", () => {
		const store = new McpServerStore(fakeSqlStorage());
		store.set("zebra", "https://z.test/mcp", {});
		store.set("alpha", "https://a.test/mcp", {});
		expect(store.list().map((s) => s.name)).toEqual(["alpha", "zebra"]);
		expect(store.get("missing")).toBeUndefined();
	});

	it("set overwrites an existing row and bumps updatedAt without changing createdAt", async () => {
		const store = new McpServerStore(fakeSqlStorage());
		store.set("demo", "https://old.test/mcp", {});
		const first = store.get("demo")!;
		await new Promise((resolve) => setTimeout(resolve, 2));
		store.set("demo", "https://new.test/mcp", { Authorization: "MCP-demo-Authorization" });
		const second = store.get("demo")!;
		expect(second.url).toBe("https://new.test/mcp");
		expect(second.createdAt).toBe(first.createdAt);
		expect(second.updatedAt).not.toBe(first.updatedAt);
	});

	it("delete removes the row and reports whether one existed", () => {
		const store = new McpServerStore(fakeSqlStorage());
		store.set("demo", "https://x.test/mcp", {});
		expect(store.delete("demo")).toBe(true);
		expect(store.get("demo")).toBeUndefined();
		expect(store.delete("demo")).toBe(false);
	});
});

describe("mcpHeaderSecretName", () => {
	it("is deterministic for the same server/header", () => {
		expect(mcpHeaderSecretName("demo", "Authorization")).toBe(mcpHeaderSecretName("demo", "Authorization"));
	});

	it("differs across servers or headers", () => {
		expect(mcpHeaderSecretName("demo", "Authorization")).not.toBe(mcpHeaderSecretName("other", "Authorization"));
		expect(mcpHeaderSecretName("demo", "Authorization")).not.toBe(mcpHeaderSecretName("demo", "X-Api-Key"));
	});

	it("sanitizes characters a secret name does not allow", () => {
		expect(mcpHeaderSecretName("demo", "X Api/Key")).toMatch(/^[A-Za-z0-9_-]+$/);
	});
});
