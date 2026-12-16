import { describe, expect, it, vi } from "vitest";
import { liveModels } from "../src/live-models";
import type { Env } from "../src/env";

function env(overrides: Partial<Env> = {}): Env {
	return { AI: {} as Ai, IRIS_API_TOKEN: "t", IRIS_ENCRYPTION_KEY: "k", ...overrides } as Env;
}

async function errorMessage(models: ReturnType<typeof liveModels>["models"], model: ReturnType<typeof liveModels>["model"]) {
	const reply = await models.completeSimple(models.getModel(model.provider, model.id)!, {
		messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
	});
	return reply;
}

describe("liveModels - provider/source selection", () => {
	it("defaults to anthropic, missing when no key is configured anywhere", async () => {
		const { model, source } = liveModels(env());
		expect(source).toBe("missing");
		expect(model.provider).toBe("faux");
		const { models } = liveModels(env());
		const reply = await errorMessage(models, model);
		expect(reply.stopReason).toBe("error");
		expect(reply.errorMessage).toContain("model_key_missing");
	});

	it("uses the env key when set, reports source env", () => {
		const { model, source } = liveModels(env({ IRIS_MODEL_PROVIDER: "anthropic", IRIS_MODEL_API_KEY: "sk-env" }));
		expect(source).toBe("env");
		expect(model).toEqual({ provider: "anthropic", id: "claude-sonnet-5-5" });
	});

	it("an api-set key overrides the env key, reports source api", () => {
		const { source } = liveModels(env({ IRIS_MODEL_API_KEY: "sk-env" }), { apiKey: "sk-api" });
		expect(source).toBe("api");
	});

	it("openai, with an explicit model id", () => {
		const { model, source } = liveModels(env({ IRIS_MODEL_PROVIDER: "openai", IRIS_MODEL_API_KEY: "sk", IRIS_MODEL: "gpt-4.1" }));
		expect(source).toBe("env");
		expect(model).toEqual({ provider: "openai", id: "gpt-4.1" });
	});

	it("an unknown model id for a real provider is missing, not a crash", async () => {
		const { model, models } = liveModels(env({ IRIS_MODEL_PROVIDER: "openai", IRIS_MODEL_API_KEY: "sk", IRIS_MODEL: "not-a-real-model" }));
		const reply = await errorMessage(models, model);
		expect(reply.errorMessage).toContain("unknown model");
	});

	it("an unknown provider value is missing, not a crash", async () => {
		const { model, models } = liveModels(env({ IRIS_MODEL_PROVIDER: "mistral" }));
		const reply = await errorMessage(models, model);
		expect(reply.errorMessage).toContain("unknown provider");
	});

	it("workers-ai needs no key at all, and resolves to the default tool-calling model", () => {
		const { model, source, selectedProvider } = liveModels(env({ IRIS_MODEL_PROVIDER: "workers-ai" }));
		expect(source).toBe("env");
		expect(model.id).toBe("@cf/openai/gpt-oss-120b");
		expect(selectedProvider).toBe("workers-ai");
	});

	it("selectedProvider reports which path was actually chosen, for the limited-model prompt note", () => {
		expect(liveModels(env({ IRIS_MODEL_PROVIDER: "anthropic", IRIS_MODEL_API_KEY: "sk" })).selectedProvider).toBe("anthropic");
		expect(liveModels(env()).selectedProvider).toBe("anthropic"); // the default, even though it ends up missing
	});

	it("the override's provider switches the provider even when env is set to something else", () => {
		const { model } = liveModels(env({ IRIS_MODEL_PROVIDER: "anthropic", IRIS_MODEL_API_KEY: "sk" }), {
			provider: "workers-ai",
		});
		expect(model.provider).toBe("cloudflare");
	});

	it("the stub escape hatch is reachable, and only reachable by explicitly asking for it", () => {
		const { model } = liveModels(env({ IRIS_MODEL_PROVIDER: "stub" }));
		expect(model.provider).toBe("faux");
	});
});

// createAI's "binding" mode sends provider-native requests through env.AI.fetch(url, init),
// a Cloudflare-specific method on the real Ai binding - not global fetch.
function fakeAiBinding(capture: { url: string; headers: Record<string, string> }[]): Ai {
	return {
		fetch: vi.fn(async (url: string, init?: RequestInit) => {
			capture.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
			return new Response("{}", { status: 500 }); // failure is fine - this only asserts on the outgoing request
		}),
	} as unknown as Ai;
}

describe("liveModels - the gateway wiring actually attaches the caller's key", () => {
	it("an anthropic request carries x-api-key and anthropic-version headers", async () => {
		const seen: { url: string; headers: Record<string, string> }[] = [];
		const { model, models } = liveModels(env({ AI: fakeAiBinding(seen), IRIS_MODEL_PROVIDER: "anthropic", IRIS_MODEL_API_KEY: "sk-ant-test" }));
		await errorMessage(models, model).catch(() => undefined);
		expect(seen.length).toBeGreaterThan(0);
		expect(seen[0]!.headers["x-api-key"]).toBe("sk-ant-test");
		expect(seen[0]!.headers["anthropic-version"]).toBe("2023-06-01");
	});

	it("an openai request carries a bearer Authorization header", async () => {
		const seen: { url: string; headers: Record<string, string> }[] = [];
		const { model, models } = liveModels(env({ AI: fakeAiBinding(seen), IRIS_MODEL_PROVIDER: "openai", IRIS_MODEL_API_KEY: "sk-oai-test" }));
		await errorMessage(models, model).catch(() => undefined);
		expect(seen.length).toBeGreaterThan(0);
		expect(seen[0]!.headers.authorization).toBe("Bearer sk-oai-test");
	});

	describe("amazon-bedrock", () => {
		const bedrock = (overrides: Partial<Env> = {}) => env({ IRIS_MODEL_PROVIDER: "amazon-bedrock", ...overrides });

		it("env key: source env, default model id, selectedProvider amazon-bedrock", () => {
			const { model, source, selectedProvider } = liveModels(bedrock({ IRIS_MODEL_API_KEY: "bk" }));
			expect(source).toBe("env");
			expect(selectedProvider).toBe("amazon-bedrock");
			expect(model).toEqual({ provider: "amazon-bedrock", id: "us.anthropic.claude-sonnet-4-6" });
		});

		it("an api override key reports source api and wins over env", () => {
			expect(liveModels(bedrock({ IRIS_MODEL_API_KEY: "bk" }), { apiKey: "bk2" }).source).toBe("api");
			expect(liveModels(bedrock(), { apiKey: "bk2" }).source).toBe("api");
		});

		it("no key is model_key_missing, not a crash", async () => {
			const { model, models, source } = liveModels(bedrock());
			expect(source).toBe("missing");
			expect((await errorMessage(models, model)).errorMessage).toContain("model_key_missing");
		});

		it("IRIS_MODEL and the override model pass through as the model id", () => {
			expect(liveModels(bedrock({ IRIS_MODEL_API_KEY: "bk", IRIS_MODEL: "eu.amazon.nova-pro-v1:0" })).model.id).toBe("eu.amazon.nova-pro-v1:0");
			expect(liveModels(bedrock({ IRIS_MODEL_API_KEY: "bk", IRIS_MODEL: "a.b" }), { model: "c.d" }).model.id).toBe("c.d");
		});

		it("a valid IRIS_MODEL_REGION is accepted", () => {
			expect(liveModels(bedrock({ IRIS_MODEL_API_KEY: "bk", IRIS_MODEL_REGION: "eu-west-1" })).source).toBe("env");
		});

		it("an invalid IRIS_MODEL_REGION is model_key_missing, not a throw", async () => {
			const { model, models, source } = liveModels(bedrock({ IRIS_MODEL_API_KEY: "bk", IRIS_MODEL_REGION: "nowhere" }));
			expect(source).toBe("missing");
			const reply = await errorMessage(models, model);
			expect(reply.errorMessage).toContain("model_key_missing");
			expect(reply.errorMessage).toContain("IRIS_MODEL_REGION");
		});
	});
});
