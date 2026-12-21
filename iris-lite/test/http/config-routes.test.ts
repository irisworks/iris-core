import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/router";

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

	it("accepts a Foundry model and stores its base URL with settings", async () => {
		const response = await put({
			provider: "azure-foundry",
			model: "deployment",
			baseUrl: "https://account.cognitiveservices.azure.com/openai/v1",
			apiKey: "foundry-key",
		});
		expect(response.status).toBe(200);
		expect(workspace.getSetting("model_provider")).toBe("azure-foundry");
		expect(workspace.getSetting("model")).toBe("deployment");
		expect(workspace.getSetting("model_base_url")).toBe("https://account.cognitiveservices.azure.com/openai/v1");
		expect(workspace.getSetting("model-api-key")).toBeUndefined();
		expect(await workspace.getSecret("model-api-key")).toBe("foundry-key");
	});

	// #344: the direct lane has no pricing table of its own, so without an operator-set rate
	// every generation's cost silently reports as 0, even on a real paid deployment.
	it("accepts and stores cost rates for the azure-foundry/custom lane", async () => {
		const response = await put({
			provider: "azure-foundry",
			model: "deployment",
			baseUrl: "https://account.cognitiveservices.azure.com/openai/v1",
			apiKey: "foundry-key",
			costPerMillionInput: 0.3,
			costPerMillionOutput: 1.2,
		});
		expect(response.status).toBe(200);
		const result = (await response.json()) as { costPerMillionInput?: number; costPerMillionOutput?: number };
		expect(result.costPerMillionInput).toBe(0.3);
		expect(result.costPerMillionOutput).toBe(1.2);
		expect(workspace.getSetting("model_cost_input_per_million")).toBe(0.3);
		expect(workspace.getSetting("model_cost_output_per_million")).toBe(1.2);
	});

	it("rejects a negative or non-number cost rate", async () => {
		for (const bad of [-1, "0.3", Number.NaN, Number.POSITIVE_INFINITY]) {
			const response = await put({ provider: "azure-foundry", model: "m", baseUrl: "https://a.cognitiveservices.azure.com/openai/v1", apiKey: "k", costPerMillionInput: bad });
			expect(response.status).toBe(400);
		}
	});

	it("rejects a cost rate for a provider other than azure-foundry/custom", async () => {
		const response = await put({ provider: "anthropic", apiKey: "k", costPerMillionInput: 1 });
		expect(response.status).toBe(400);
	});

	it("rejects an invalid Foundry base URL without changing settings", async () => {
		for (const baseUrl of ["http://account.cognitiveservices.azure.com/openai/v1", "https://example.com/v1"]) {
			const response = await put({ provider: "azure-foundry", baseUrl });
			expect(response.status).toBe(400);
			expect(workspace.getSetting("model_base_url")).toBeUndefined();
		}
	});

	it("rejects a custom base URL on a loopback, private, link-local or internal host, and stores nothing", async () => {
		for (const baseUrl of ["https://127.0.0.1/v1", "https://169.254.169.254/v1", "https://10.0.0.1/v1", "https://localhost/v1", "https://db.internal/v1"]) {
			const response = await put({ provider: "custom", model: "m", baseUrl });
			expect(response.status).toBe(400);
			expect(workspace.getSetting("model_base_url")).toBeUndefined();
		}
		expect((await put({ provider: "custom", model: "m", baseUrl: "https://llm.example.com/v1", apiKey: "k" })).status).toBe(200);
	});

	it("rejects non-string keys and models before changing any stored configuration", async () => {
		await put({ provider: "anthropic", model: "claude-sonnet-5-5", apiKey: "existing-key" });

		expect((await put({ provider: "openai", apiKey: 123 })).status).toBe(400);
		expect((await put({ provider: "openai", model: { id: "gpt-5" } })).status).toBe(400);

		expect(workspace.getSetting("model_provider")).toBe("anthropic");
		expect(workspace.getSetting("model")).toBe("claude-sonnet-5-5");
		expect(await workspace.getSecret("model-api-key")).toBe("existing-key");
	});

	it("rejects empty strings, which would shadow the deploy-time values", async () => {
		for (const body of [{ apiKey: "" }, { model: "  " }, { baseUrl: "" }, { region: "" }]) {
			expect((await put({ provider: "custom", ...body })).status).toBe(400);
		}
		expect(workspace.getSetting("model_provider")).toBeUndefined();
	});

	// IRIS-346: region used to be accepted and echoed back by this route but never stored or
	// used - only the IRIS_MODEL_REGION Worker secret worked. It must now flow through the
	// same as every other field here.
	it("stores and echoes a Bedrock region, and a later PUT with no region leaves it in place", async () => {
		const response = await put({ provider: "amazon-bedrock", apiKey: "bk", region: "ap-south-1" });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ provider: "amazon-bedrock", region: "ap-south-1" });
		expect(workspace.getSetting("model_region")).toBe("ap-south-1");

		const again = await put({ model: "us.anthropic.claude-sonnet-4-6" });
		expect(await again.json()).toMatchObject({ region: "ap-south-1" });
	});

	it("re-checks the stored base URL when the provider changes", async () => {
		await put({ provider: "custom", baseUrl: "https://models.example.com/v1" });

		const response = await put({ provider: "azure-foundry" });

		expect(response.status).toBe(400);
		expect(workspace.getSetting("model_provider")).toBe("custom");
		expect((await put({ provider: "anthropic" })).status).toBe(200);
	});

	it("accepts HTTPS custom OpenAI-compatible endpoints", async () => {
		const response = await put({ provider: "custom", baseUrl: "https://models.example.com/v1" });
		expect(response.status).toBe(200);
		expect(workspace.getSetting("model_base_url")).toBe("https://models.example.com/v1");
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
