import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import type { SessionWire } from "../../src/agent/iris-workspace";
import worker from "../../src/router";

const TOKEN = "s3cret";

/** A fake IRIS_WORKSPACE stub over a plain Map, exercising the routes' request/response/validation logic - SessionRegistry's own logic is covered separately, in session-registry.test.ts. */
function fakeWorkspace() {
	const rows = new Map<string, SessionWire>();
	let now = 1_000;
	const stub = {
		createSession(input: { id: string; transport: string; userId?: string; title?: string; metadata?: string }) {
			const row: SessionWire = {
				id: input.id,
				transport: input.transport as SessionWire["transport"],
				externalKey: null,
				title: input.title ?? null,
				userId: input.userId ?? null,
				createdAt: now,
				lastActiveAt: now++,
				status: "active",
				integrations: "{}",
				metadata: input.metadata ?? "{}",
			};
			rows.set(row.id, row);
			return row;
		},
		listSessions() {
			return { sessions: [...rows.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt) };
		},
		getSession(id: string) {
			return rows.get(id);
		},
		patchSession(id: string, patch: { title?: string; metadata?: string }) {
			const existing = rows.get(id);
			if (!existing) return undefined;
			const updated: SessionWire = {
				...existing,
				title: patch.title !== undefined ? patch.title : existing.title,
				metadata: patch.metadata !== undefined ? JSON.stringify({ ...JSON.parse(existing.metadata), ...JSON.parse(patch.metadata) }) : existing.metadata,
			};
			rows.set(id, updated);
			return updated;
		},
		deleteSession(id: string) {
			return rows.delete(id);
		},
	};
	return { stub, rows };
}

let workspace: ReturnType<typeof fakeWorkspace>;
let env: Env;

beforeEach(() => {
	workspace = fakeWorkspace();
	env = { IRIS_API_TOKEN: TOKEN, IRIS_WORKSPACE: { getByName: () => workspace.stub } } as unknown as Env;
});

function req(path: string, init: RequestInit = {}): Request {
	const headers = new Headers(init.headers);
	headers.set("Authorization", `Bearer ${TOKEN}`);
	return new Request(`https://example.com${path}`, { ...init, headers });
}

describe("POST /sessions", () => {
	it("creates a session and returns just its id", async () => {
		const response = await worker.fetch(req("/sessions", { method: "POST", body: JSON.stringify({ title: "hi" }) }), env);
		expect(response.status).toBe(201);
		const body = (await response.json()) as { id: string };
		expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(workspace.rows.get(body.id)?.title).toBe("hi");
	});

	it("accepts an empty body", async () => {
		const response = await worker.fetch(req("/sessions", { method: "POST" }), env);
		expect(response.status).toBe(201);
	});

	it("answers 400 for invalid JSON", async () => {
		const response = await worker.fetch(req("/sessions", { method: "POST", body: "{not json" }), env);
		expect(response.status).toBe(400);
	});

	it("requires the bearer token", async () => {
		const response = await worker.fetch(new Request("https://example.com/sessions", { method: "POST" }), env);
		expect(response.status).toBe(401);
	});
});

describe("GET /sessions", () => {
	it("lists sessions newest first", async () => {
		await worker.fetch(req("/sessions", { method: "POST", body: JSON.stringify({ title: "first" }) }), env);
		await worker.fetch(req("/sessions", { method: "POST", body: JSON.stringify({ title: "second" }) }), env);
		const response = await worker.fetch(req("/sessions"), env);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { sessions: { title: string }[] };
		expect(body.sessions.map((s) => s.title)).toEqual(["second", "first"]);
	});

	it("answers 400 for a non-positive limit", async () => {
		const response = await worker.fetch(req("/sessions?limit=0"), env);
		expect(response.status).toBe(400);
	});
});

describe("GET /sessions/:id", () => {
	it("returns the session, with metadata parsed back into an object", async () => {
		const created = await worker.fetch(req("/sessions", { method: "POST", body: JSON.stringify({ metadata: { a: 1 } }) }), env);
		const { id } = (await created.json()) as { id: string };
		const response = await worker.fetch(req(`/sessions/${id}`), env);
		expect(response.status).toBe(200);
		expect((await response.json()) as { metadata: unknown }).toMatchObject({ id, metadata: { a: 1 } });
	});

	it("answers 404 for a session that does not exist", async () => {
		const response = await worker.fetch(req("/sessions/nope"), env);
		expect(response.status).toBe(404);
	});
});

describe("PATCH /sessions/:id", () => {
	it("updates title and merges metadata, leaving an omitted field untouched", async () => {
		const created = await worker.fetch(req("/sessions", { method: "POST", body: JSON.stringify({ title: "first", metadata: { a: 1 } }) }), env);
		const { id } = (await created.json()) as { id: string };

		const titleOnly = await worker.fetch(req(`/sessions/${id}`, { method: "PATCH", body: JSON.stringify({ title: "second" }) }), env);
		expect((await titleOnly.json()) as { title: string; metadata: unknown }).toMatchObject({ title: "second", metadata: { a: 1 } });

		const metadataOnly = await worker.fetch(req(`/sessions/${id}`, { method: "PATCH", body: JSON.stringify({ metadata: { b: 2 } }) }), env);
		expect((await metadataOnly.json()) as { title: string; metadata: unknown }).toMatchObject({ title: "second", metadata: { a: 1, b: 2 } });
	});

	it("answers 404 for a session that does not exist", async () => {
		const response = await worker.fetch(req("/sessions/nope", { method: "PATCH", body: "{}" }), env);
		expect(response.status).toBe(404);
	});
});

describe("DELETE /sessions/:id", () => {
	it("deletes the session", async () => {
		const created = await worker.fetch(req("/sessions", { method: "POST" }), env);
		const { id } = (await created.json()) as { id: string };

		const response = await worker.fetch(req(`/sessions/${id}`, { method: "DELETE" }), env);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
		expect(workspace.rows.has(id)).toBe(false);
	});

	it("answers 404 for a session that does not exist", async () => {
		const response = await worker.fetch(req("/sessions/nope", { method: "DELETE" }), env);
		expect(response.status).toBe(404);
	});
});

describe("method not allowed", () => {
	it("rejects DELETE on /sessions and PUT on /sessions/:id", async () => {
		expect((await worker.fetch(req("/sessions", { method: "DELETE" }), env)).status).toBe(405);
		expect((await worker.fetch(req("/sessions/s1", { method: "PUT" }), env)).status).toBe(405);
	});
});
