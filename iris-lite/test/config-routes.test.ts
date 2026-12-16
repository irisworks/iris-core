import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/router";

const TOKEN = "s3cret";

/** A fake IRIS_WORKSPACE stub over plain maps, exercising the route's own request/response/validation
 * logic - liveModels' own precedence and error logic is covered separately, in live-models.test.ts. */
function fakeWorkspace() {
	const settings = new Map<string, unknown>();
	const secrets = new Map<string, string>();
	return {
		getSetting: (key: string) => settings.get(key),
		setSetting: (key: string, value: unknown) => void settings.set(key, value),
		getSecret: async (name: string) => secrets.get(name),
		setSecret: async (name: string, value: string) => void secrets.set(name, value),
		deleteSetting: (key: string) => void settings.delete(key),
		deleteSecret: (name: string) => secrets.delete(name),
	};
}

let workspace: ReturnType<typeof fakeWorkspace>;
let env: Env;

beforeEach(() => {
	workspace = fakeWorkspace();
	env = { IRIS_API_TOKEN: TOKEN, AI: {} as Ai, IRIS_WORKSPACE: { getByName: () => workspace } } as unknown as Env;
});

function put(body: unknown): Promise<Response> {
	return worker.fetch(
		new Request("https://example.com/config/model", {
			method: "PUT",
			headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
		env,
	);
}

describe("PUT /config/model", () => {
	it("needs the bearer token and the PUT method", async () => {
		const noToken = await worker.fetch(new Request("https://example.com/config/model", { method: "PUT" }), env);
		expect(noToken.status).toBe(401);
		const wrongMethod = await worker.fetch(
			new Request("https://example.com/config/model", { method: "GET", headers: { Authorization: `Bearer ${TOKEN}` } }),
			env,
		);
		expect(wrongMethod.status).toBe(405);
	});

	it("rejects an unknown provider", async () => {
		const response = await put({ provider: "mistral" });
		expect(response.status).toBe(400);
	});

	it("rejects invalid JSON", async () => {
		const response = await worker.fetch(
			new Request("https://example.com/config/model", { method: "PUT", headers: { Authorization: `Bearer ${TOKEN}` }, body: "{not json" }),
			env,
		);
		expect(response.status).toBe(400);
	});

	it("writes provider and model to settings, the key to the secret - never to settings", async () => {
		const response = await put({ provider: "anthropic", model: "claude-opus-4-6", apiKey: "sk-123" });
		expect(response.status).toBe(200);
		expect(workspace.getSetting("model_provider")).toBe("anthropic");
		expect(workspace.getSetting("model")).toBe("claude-opus-4-6");
		expect(workspace.getSetting("model-api-key")).toBeUndefined();
		expect(await workspace.getSecret("model-api-key")).toBe("sk-123");
	});

	it("an omitted field leaves the existing value untouched", async () => {
		await put({ provider: "anthropic", apiKey: "sk-1" });
		await put({ model: "claude-opus-4-6" });
		expect(workspace.getSetting("model_provider")).toBe("anthropic");
		expect(workspace.getSetting("model")).toBe("claude-opus-4-6");
		expect(await workspace.getSecret("model-api-key")).toBe("sk-1");
	});

	it("reports source missing, then env is irrelevant once an api key is set - reports api", async () => {
		const missing = await put({ provider: "anthropic" });
		expect((await missing.json()) as { source: string }).toMatchObject({ source: "missing" });
		const withKey = await put({ apiKey: "sk-1" });
		expect((await withKey.json()) as { source: string }).toMatchObject({ source: "api" });
	});

	it("reports source env when only the deploy-time key is set, no override", async () => {
		env = { ...env, IRIS_MODEL_API_KEY: "sk-env" } as Env;
		const response = await put({ provider: "openai" });
		expect((await response.json()) as { source: string }).toMatchObject({ source: "env" });
	});

	it("accepts amazon-bedrock; a key makes source api, no key is missing", async () => {
		expect(await (await put({ provider: "amazon-bedrock" })).json()).toMatchObject({ provider: "amazon-bedrock", source: "missing" });
		expect(await (await put({ apiKey: "bk" })).json()).toMatchObject({ provider: "amazon-bedrock", source: "api" });
	});

	it("switching provider drops the old provider's stored model and key, unless the request replaces them", async () => {
		await put({ provider: "anthropic", model: "claude-opus-4-6", apiKey: "sk-1" });
		await put({ provider: "amazon-bedrock" });
		expect(workspace.getSetting("model")).toBeUndefined();
		expect(await workspace.getSecret("model-api-key")).toBeUndefined();
		await put({ provider: "openai", model: "gpt-4.1", apiKey: "sk-2" });
		await put({ provider: "openai" });
		expect(workspace.getSetting("model")).toBe("gpt-4.1");
		expect(await workspace.getSecret("model-api-key")).toBe("sk-2");
	});

	it("a bad IRIS_MODEL_REGION does not make the route throw", async () => {
		env = { ...env, IRIS_MODEL_REGION: "not a region" } as Env;
		const response = await put({ provider: "amazon-bedrock", apiKey: "bk" });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ source: "missing" });
	});
});
