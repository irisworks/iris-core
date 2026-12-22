import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/router";
import { SecretStore } from "../../src/secrets/secret-store";
import { fakeSqlStorage } from "../fake-sql-storage";

function setup() {
	const store = new SecretStore(fakeSqlStorage(), Buffer.alloc(32, 7).toString("base64"));
	const env = {
		IRIS_API_TOKEN: "tok",
		IRIS_WORKSPACE: { getByName: () => ({ listSecrets: () => store.list(), getSecret: (n: string) => store.get(n), setSecret: (n: string, v: string, o: never) => store.set(n, v, o), deleteSecret: (n: string) => store.delete(n) }) },
	} as unknown as Env;
	const call = (method: string, path: string, body?: unknown, auth = "Bearer tok") =>
		worker.fetch(new Request(`https://x.test${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { Authorization: auth } }), env);
	return { call, store };
}

describe("/secrets", () => {
	it("needs the bearer token", async () => {
		expect((await setup().call("GET", "/secrets", undefined, "Bearer no")).status).toBe(401);
	});

	it("PUT with no flags hides the value from GET by default (agentReadable: false)", async () => {
		const { call } = setup();
		expect((await call("PUT", "/secrets/NOTE", { value: "hunter2hunter2" })).status).toBe(201);
		const list = await (await call("GET", "/secrets")).text();
		expect(list).toContain("NOTE");
		expect(list).not.toContain("hunter2");
		const body = await (await call("GET", "/secrets/NOTE")).json();
		expect(body).toMatchObject({ name: "NOTE", agentReadable: false, proxyOnly: false });
		expect(body).not.toHaveProperty("value");
	});

	it("PUT with agentReadable: true explicitly returns the value through GET :name", async () => {
		const { call } = setup();
		expect((await call("PUT", "/secrets/NOTE", { value: "hunter2hunter2", agentReadable: true })).status).toBe(201);
		expect(await (await call("GET", "/secrets/NOTE")).json()).toMatchObject({ name: "NOTE", agentReadable: true, proxyOnly: false, value: "hunter2hunter2" });
	});

	it("never returns the value of a proxyOnly or non-agentReadable secret", async () => {
		const { call } = setup();
		await call("PUT", "/secrets/P", { value: "v-proxy-only", proxyOnly: true, agentReadable: true }); // proxyOnly wins
		await call("PUT", "/secrets/H", { value: "v-hidden", agentReadable: false });
		for (const name of ["P", "H"]) {
			const body = await (await call("GET", `/secrets/${name}`)).json();
			expect(body).not.toHaveProperty("value");
			expect(body).toMatchObject({ agentReadable: false });
		}
		expect(await (await call("GET", "/secrets/P")).json()).toMatchObject({ proxyOnly: true });
	});

	it("validates, deletes, and 404s", async () => {
		const { call, store } = setup();
		expect((await call("PUT", "/secrets/bad name", { value: "x" })).status).toBe(400);
		expect((await call("PUT", "/secrets/A", { value: "" })).status).toBe(400);
		expect((await call("PUT", "/secrets/A", { value: "x", proxyOnly: "yes" })).status).toBe(400);
		expect((await call("PUT", "/secrets/A", "not an object")).status).toBe(400);
		expect((await call("PUT", "/secrets/A", null)).status).toBe(400);
		expect((await call("GET", "/secrets/A")).status).toBe(404);
		await store.set("A", "value-value");
		expect((await call("DELETE", "/secrets/A")).status).toBe(200);
		expect((await call("DELETE", "/secrets/A")).status).toBe(404);
		expect((await call("POST", "/secrets/A")).status).toBe(405);
	});
});
