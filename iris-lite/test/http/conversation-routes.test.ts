import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/router";

type Row = { id: string; status: "active" | "deleting" } | undefined;

// IRIS_CHANNEL throws if a route reaches it: a refused id must never create or wake a conversation.
function makeEnv(row: Row): { env: Env; reached: string[] } {
	const reached: string[] = [];
	const channel = new Proxy({}, { get: (_target, method) => async () => (reached.push(String(method)), method === "waitForMessage" ? { text: "hi", status: "done" } : method === "getHistory" ? [] : false) });
	const env = {
		IRIS_API_TOKEN: "s3cret",
		IRIS_WORKSPACE: { getByName: () => ({ getSession: async () => row }) },
		IRIS_CHANNEL: { getByName: () => channel },
	} as unknown as Env;
	return { env, reached };
}

const routes: Array<{ name: string; method: string; path: string; body?: string }> = [
	{ name: "message", method: "POST", path: "message", body: JSON.stringify({ text: "x" }) },
	{ name: "operations", method: "GET", path: "operations/op-1" },
	{ name: "stream", method: "GET", path: "stream" },
	{ name: "history", method: "GET", path: "history" },
	{ name: "stop", method: "POST", path: "stop" },
	{ name: "reset", method: "POST", path: "reset" },
	{ name: "inject-turn", method: "POST", path: "inject-turn", body: JSON.stringify({ text: "x" }) },
	{ name: "attachments", method: "POST", path: "attachments", body: "x" },
	{ name: "warm", method: "POST", path: "warm" },
	{ name: "abort", method: "POST", path: "abort" },
];

const call = (env: Env, route: (typeof routes)[number]) =>
	worker.fetch(
		new Request(`https://example.com/sessions/nope/${route.path}`, {
			method: route.method,
			body: route.body,
			headers: { Authorization: "Bearer s3cret", "X-Filename": "a.txt" },
		}),
		env,
	);

describe("session routes check the registry first", () => {
	for (const route of routes) {
		it(`${route.name}: an id that was never created or is already deleted gets 404 and never reaches the conversation`, async () => {
			const { env, reached } = makeEnv(undefined);
			const response = await call(env, route);
			expect(response.status).toBe(404);
			expect(await response.json()).toMatchObject({ error: { code: "not_found", message: "session not found" } });
			expect(reached).toEqual([]);
		});

		it(`${route.name}: an id still being deleted gets 404`, async () => {
			const { env, reached } = makeEnv({ id: "nope", status: "deleting" });
			expect((await call(env, route)).status).toBe(404);
			expect(reached).toEqual([]);
		});
	}

	it("also refuses a deleting or unknown sessionId on the base64 workspace upload", async () => {
		const upload = (env: Env) =>
			worker.fetch(new Request("https://example.com/sessions/upload", { method: "POST", headers: { Authorization: "Bearer s3cret" }, body: JSON.stringify({ filename: "a.txt", contentBase64: "eA==", sessionId: "nope" }) }), env);
		for (const row of [undefined, { id: "nope", status: "deleting" as const }]) {
			const { env, reached } = makeEnv(row);
			expect((await upload(env)).status).toBe(404);
			expect(reached).toEqual([]);
		}
	});

	it("lets an active session through to its conversation", async () => {
		const { env, reached } = makeEnv({ id: "nope", status: "active" });
		const response = await call(env, routes[0]);
		expect(response.status).toBe(200);
		expect(reached).toContain("submitMessage");
	});

	it("still answers 405 for a wrong method before looking anything up", async () => {
		const { env, reached } = makeEnv(undefined);
		const response = await worker.fetch(new Request("https://example.com/sessions/nope/message", { method: "GET", headers: { Authorization: "Bearer s3cret" } }), env);
		expect(response.status).toBe(405);
		expect(reached).toEqual([]);
	});
});
