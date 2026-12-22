import { isPublicHost } from "../http/public-host";
import { createAI } from "agents/models/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import {
	createModels,
	createProvider,
	fauxAssistantMessage,
	fauxProvider,
	type FauxResponseFactory,
	type MutableModels,
	type Model,
	type Provider,
} from "@earendil-works/pi-ai";
import type { PiModel } from "agents/harness/pi";
import type { Env } from "../env";
import { bedrockModels } from "./bedrock-model";
import { stubModels } from "./stub-model";

/** Which key source is answering a request, for `/setup/status`. */
export type ModelSource = "env" | "api" | "missing";

/** `IrisWorkspace` settings keys `PUT /config/model` writes to; `IrisChannel` reads them back. */
export const MODEL_PROVIDER_SETTING = "model_provider";
export const MODEL_SETTING = "model";
export const MODEL_BASE_URL_SETTING = "model_base_url";
export const MODEL_REGION_SETTING = "model_region";
/** The `SecretStore` name `PUT /config/model` writes the key to. */
export const MODEL_API_KEY_SECRET = "model-api-key";
/**
 * USD per million tokens for the `azure-foundry`/`custom` direct lane (#344): no pricing table
 * covers a self-hosted or BYOK endpoint, so without these the lane's cost is always 0, even
 * though the provider genuinely billed for it. Unset: cost stays 0, same as before.
 */
export const MODEL_COST_INPUT_SETTING = "model_cost_input_per_million";
export const MODEL_COST_OUTPUT_SETTING = "model_cost_output_per_million";

/** Settings/secret override from `PUT /config/model`, already read and decrypted. */
export interface ModelOverride {
	provider?: string;
	model?: string;
	baseUrl?: string;
	region?: string;
	apiKey?: string;
	/** USD per million input/output tokens, direct lane only (#344). Unset: cost reports as 0. */
	costPerMillionInput?: number;
	costPerMillionOutput?: number;
}

const DEFAULT_MODEL: Record<string, string> = {
	anthropic: "claude-sonnet-5-5",
	openai: "gpt-5",
	"workers-ai": "@cf/openai/gpt-oss-120b",
};

/** A provider every request fails against, with a clear reason - never a throw at construction time. */
function modelError(errorMessage: string): { models: MutableModels; model: PiModel } {
	const faux = fauxProvider();
	const answer: FauxResponseFactory = () => {
		faux.appendResponses([answer]);
		return fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage,
		});
	};
	faux.setResponses([answer]);
	const models = createModels();
	models.setProvider(faux.provider);
	const m = faux.getModel();
	return { models, model: { provider: m.provider, id: m.id } };
}

function modelKeyMissing(label: string): { models: MutableModels; model: PiModel } {
	return modelError(`model_key_missing: set IRIS_MODEL_API_KEY, or PUT /config/model, for ${label}`);
}

/**
 * A config value itself is wrong (not a missing key) - a provider or model id no catalogue entry matches
 * (IRIS-329: this used to call modelKeyMissing, which misreports a bad model id as a missing key).
 */
function modelUnknown(label: string): { models: MutableModels; model: PiModel } {
	return modelError(`model_unknown: ${label}`);
}

// No stored credential to resolve - the key is injected per-call as a header instead (see
// gatewayProvider below), so this just reports "configured" without doing anything.
const NO_OP_AUTH = {
	apiKey: {
		name: "Iris Lite (key injected per-call)",
		resolve: async () => ({ auth: {} }),
	},
};

/**
 * Wraps a single catalog model so Models.getModel(id, provider) finds it, while every
 * actual request goes through createAI's own stream/streamSimple - the gateway lane,
 * with the caller's key attached as a request header (see docs/plans/iris-lite-m1.9-plan.md,
 * "How BYOK actually gets sent" - confirmed against the live test account to genuinely
 * reach the upstream provider).
 */
function gatewayProvider(id: string, model: Model<string>, ai: ReturnType<typeof createAI>, headers: Record<string, string>): Provider {
	return createProvider({
		id,
		auth: NO_OP_AUTH,
		models: [model],
		api: {
			stream: (m, context, options) => ai.stream(m, context, { ...options, headers: { ...headers, ...options?.headers } }),
			streamSimple: (m, context, options) => ai.streamSimple(m, context, { ...options, headers: { ...headers, ...options?.headers } }),
		},
	});
}

function anthropicAuthHeaders(apiKey: string): Record<string, string> {
	return { "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
}

function openaiAuthHeaders(apiKey: string): Record<string, string> {
	return { Authorization: `Bearer ${apiKey}` };
}

export function isDirectBaseUrl(provider: string, value: string): boolean {
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return false;
		if (!isPublicHost(url.hostname)) return false;
		if (provider === "azure-foundry") return url.hostname.endsWith(".cognitiveservices.azure.com");
		return provider === "custom";
	} catch {
		return false;
	}
}

function directProvider(
	provider: "azure-foundry" | "custom",
	modelId: string,
	baseUrl: string,
	apiKey: string,
	cost: { input: number; output: number },
): Provider<"openai-completions"> {
	const model: Model<"openai-completions"> = {
		id: modelId,
		name: modelId,
		api: "openai-completions",
		provider,
		baseUrl,
		input: ["text"],
		// No pricing table covers a self-hosted/BYOK endpoint (#344): 0 unless the operator set
		// costPerMillionInput/Output via PUT /config/model. cacheRead/cacheWrite stay 0 either
		// way - whether this lane even reports cache tokens isn't confirmed, so inventing a rate
		// for them would be a guess, not a measurement.
		cost: { input: cost.input, output: cost.output, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 128_000,
		maxTokens: 16_384,
		compat: {
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
			supportsStore: false,
		},
	};
	return createProvider({
		id: provider,
		name: provider === "azure-foundry" ? "Azure AI Foundry" : "Custom OpenAI-compatible",
		baseUrl,
		auth: {
			apiKey: {
				name: "Iris Lite direct model key",
				resolve: async () => ({ auth: { apiKey } }),
			},
		},
		models: [model],
		api: openAICompletionsApi(),
	});
}

/**
 * Resolves the model IrisChannel's harness uses. Four real providers
 * (anthropic default, openai, workers-ai, amazon-bedrock), direct OpenAI-compatible providers,
 * plus an undocumented "stub" value
 * that keeps the scripted model reachable for every existing test - see
 * docs/plans/iris-lite-m1.9-plan.md, "The stub's escape hatch".
 */
export function liveModels(
	env: Env,
	override?: ModelOverride,
): { models: MutableModels; model: PiModel; source: ModelSource; selectedProvider: string } {
	const provider = override?.provider ?? env.IRIS_MODEL_PROVIDER ?? "anthropic";

	if (provider === "stub") {
		return { ...stubModels(), source: "missing", selectedProvider: provider };
	}

	const modelId = override?.model ?? env.IRIS_MODEL ?? DEFAULT_MODEL[provider];

	if (provider === "workers-ai") {
		const ai = createAI({ binding: env.AI });
		// Without this, a reasoning model's catalog default (as low as 8192, shared between hidden
		// reasoning and visible text) runs out after ~100-150 characters of real answer (IRIS-326).
		// Matches the direct lane's own maxTokens below.
		const cf = ai(modelId, { maxTokens: 16_384 });
		const models = createModels();
		models.setProvider(ai.provider);
		return { models, model: { provider: cf.provider, id: cf.id }, source: "env", selectedProvider: provider };
	}

	if (provider === "amazon-bedrock") {
		const bedrockKey = override?.apiKey ?? env.IRIS_MODEL_API_KEY;
		if (!bedrockKey) return { ...modelKeyMissing(provider), source: "missing", selectedProvider: provider };
		try {
			const region = override?.region ?? env.IRIS_MODEL_REGION;
			const bedrock = bedrockModels({ modelId, region, apiKey: async () => bedrockKey });
			return { ...bedrock, source: override?.apiKey ? "api" : "env", selectedProvider: provider };
		} catch (error) {
			// A bad IRIS_MODEL_REGION must not throw out of IrisChannel's field initializer.
			return { ...modelKeyMissing(`${provider}: ${(error as Error).message} (check region in PUT /config/model, or IRIS_MODEL_REGION)`), source: "missing", selectedProvider: provider };
		}
	}
	if (provider === "azure-foundry" || provider === "custom") {
		const baseUrl = override?.baseUrl ?? env.IRIS_MODEL_BASE_URL;
		if (!baseUrl || !isDirectBaseUrl(provider, baseUrl)) {
			return { ...modelError(`model_config_missing: a valid HTTPS baseUrl is required for ${provider}`), source: "missing", selectedProvider: provider };
		}
		if (!modelId) {
			return { ...modelError(`model_config_missing: a model id is required for ${provider}`), source: "missing", selectedProvider: provider };
		}
		const apiKey = override?.apiKey ?? env.IRIS_MODEL_API_KEY;
		const source: ModelSource = apiKey ? (override?.apiKey !== undefined ? "api" : "env") : "missing";
		if (!apiKey) return { ...modelKeyMissing(provider), source: "missing", selectedProvider: provider };
		const models = createModels();
		const cost = {
			input: override?.costPerMillionInput ?? 0,
			output: override?.costPerMillionOutput ?? 0,
		};
		models.setProvider(directProvider(provider, modelId, baseUrl, apiKey, cost));
		return { models, model: { provider, id: modelId }, source, selectedProvider: provider };
	}

	if (provider !== "anthropic" && provider !== "openai") {
		return { ...modelKeyMissing(`unknown provider "${provider}"`), source: "missing", selectedProvider: provider };
	}

	const apiKey = override?.apiKey ?? env.IRIS_MODEL_API_KEY;
	const source: ModelSource = apiKey ? (override?.apiKey !== undefined ? "api" : "env") : "missing";
	if (!apiKey) return { ...modelKeyMissing(provider), source: "missing", selectedProvider: provider };

	const catalog = provider === "anthropic" ? anthropicProvider() : openaiProvider();
	const catalogModel = catalog.getModels().find((m) => m.id === modelId);
	if (!catalogModel) {
		return { ...modelUnknown(`unknown model "${modelId}" for ${provider}`), source: "missing", selectedProvider: provider };
	}

	const ai = createAI({ binding: env.AI });
	const headers = provider === "anthropic" ? anthropicAuthHeaders(apiKey) : openaiAuthHeaders(apiKey);
	const models = createModels();
	models.setProvider(gatewayProvider(provider, catalogModel, ai, headers));
	return { models, model: { provider, id: catalogModel.id }, source, selectedProvider: provider };
}
