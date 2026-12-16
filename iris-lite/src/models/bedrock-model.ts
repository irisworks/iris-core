import {
	createAssistantMessageEventStream,
	calculateCost,
	createModels,
	createProvider,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type ImageContent,
	type JsonObject,
	type Model,
	type SimpleStreamOptions,
	type StreamOptions,
	type Tool,
	type ToolCall,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import type { PiModel } from "agents/harness/pi";

const BEDROCK_PROVIDER = "amazon-bedrock";
const BEDROCK_API = "bedrock-converse-stream";
const DEFAULT_MODEL = "us.anthropic.claude-sonnet-4-6";
const DEFAULT_REGION = "us-east-1";
type ConverseOptions = StreamOptions & { toolChoice?: unknown };

export interface BedrockModelOptions {
	modelId?: string;
	region?: string;
	apiKey: () => Promise<string | undefined>;
	fetch?: typeof globalThis.fetch;
}

/**
 * Bedrock's SDK-backed pi-ai provider depends on Node HTTP APIs. Iris Lite runs
 * in workerd, so this provider uses the Converse JSON endpoint with a Bedrock
 * bearer API key and the Worker's fetch implementation instead.
 */
export function bedrockModels(options: BedrockModelOptions): { models: ReturnType<typeof createModels>; model: PiModel } {
	const modelId = options.modelId?.trim() || DEFAULT_MODEL;
	const region = options.region?.trim() || DEFAULT_REGION;
	if (!/^[a-z]{2}(?:-[a-z0-9]+)+-\d$/.test(region)) throw new Error(`invalid Amazon Bedrock region: ${region}`);

	const endpoint = `https://bedrock-runtime.${region}.${region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com"}`;
	const model: Model<typeof BEDROCK_API> = {
		id: modelId,
		name: modelId,
		api: BEDROCK_API,
		provider: BEDROCK_PROVIDER,
		baseUrl: endpoint,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 200_000,
		maxTokens: 8_192,
	};
	const resolveKey = options.apiKey;
	const stream = (requestModel: Model<typeof BEDROCK_API>, context: TranscriptContext, request?: StreamOptions) =>
		streamBedrock(requestModel, context, request ?? {}, resolveKey, options.fetch ?? globalThis.fetch);
	const streamSimple = (requestModel: Model<typeof BEDROCK_API>, context: TranscriptContext, request?: SimpleStreamOptions) =>
		streamBedrock(requestModel, context, request ?? {}, resolveKey, options.fetch ?? globalThis.fetch);

	const models = createModels();
	models.setProvider(
		createProvider({
			id: BEDROCK_PROVIDER,
			name: "Amazon Bedrock",
			models: [model],
			auth: {
				apiKey: {
					name: "Amazon Bedrock API key",
					check: async ({ signal }) => {
						signal.throwIfAborted();
						return (await resolveKey()) ? { type: "api_key", source: "Iris configuration" } : undefined;
					},
					resolve: async ({ signal }) => {
						signal.throwIfAborted();
						const key = await resolveKey();
						signal.throwIfAborted();
						return key ? { auth: { apiKey: key }, source: "Iris configuration" } : undefined;
					},
				},
			},
			api: {
				[BEDROCK_API]: {
					stream,
					streamSimple,
				},
			},
		}),
	);

	return { models, model: { provider: BEDROCK_PROVIDER, id: modelId } };
}

function streamBedrock(
	model: Model<typeof BEDROCK_API>,
	context: TranscriptContext,
	options: ConverseOptions,
	resolveKey: () => Promise<string | undefined>,
	fetcher: typeof globalThis.fetch,
): ReturnType<typeof createAssistantMessageEventStream> {
	const stream = createAssistantMessageEventStream();
	void (async () => {
		let message = newAssistantMessage(model);
		try {
			const key = await resolveKey();
			if (!key) throw new Error("Amazon Bedrock API key is not configured");
			const payload = converseRequest(context, model, options);
			const response = await fetcher(`${model.baseUrl}/model/${encodeURIComponent(model.id)}/converse`, {
				method: "POST",
				headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
				body: JSON.stringify(payload),
				signal: options.signal,
			});
			await options.onResponse?.({
				status: response.status,
				headers: Object.fromEntries(response.headers.entries()),
			}, model);
			if (!response.ok) {
				const detail = (await response.text()).trim();
				throw new Error(`Amazon Bedrock returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
			}

			const body = asRecord(await response.json(), "Converse response");
			const output = asRecord(body.output, "Converse response output");
			const reply = asRecord(output.message, "Converse response message");
			if (!Array.isArray(reply.content)) throw new Error("Amazon Bedrock response is missing message content");
			const usage = asRecord(body.usage, "Converse response usage");
			const inputTokens = nonNegativeNumber(usage.inputTokens, "inputTokens");
			const outputTokens = nonNegativeNumber(usage.outputTokens, "outputTokens");
			const stop = typeof body.stopReason === "string" ? body.stopReason : "end_turn";
			message.usage = usageFor(model, inputTokens, outputTokens);
			message.rawStopReason = stop;
			message.endTurn = stop === "end_turn";

			stream.push({ type: "start", partial: message });
			for (const item of reply.content) appendContent(stream, message, asRecord(item, "Converse content block"));
			message.stopReason = stop === "max_tokens" ? "length" : stop === "tool_use" ? "toolUse" : "stop";
			stream.push({ type: "done", reason: message.stopReason, message });
			stream.end(message);
		} catch (error) {
			const aborted = options.signal?.aborted || (error instanceof Error && error.name === "AbortError");
			const detail = error instanceof Error ? error.message : String(error);
			const reason: "aborted" | "error" = aborted ? "aborted" : "error";
			message = { ...message, stopReason: reason, errorMessage: detail };
			stream.push({ type: "error", reason, error: message });
			stream.end(message);
		}
	})();
	return stream;
}

function converseRequest(context: TranscriptContext, model: Model<typeof BEDROCK_API>, options: ConverseOptions) {
	const messages: Record<string, unknown>[] = [];
	const systemText: string[] = [];
	const sections = new Map<string, string>();
	const tools = new Map<string, Tool>();
	const toolResults: Record<string, unknown>[] = [];
	let historyHasTools = false;
	const flushToolResults = () => {
		if (!toolResults.length) return;
		messages.push({ role: "user", content: toolResults.splice(0) });
	};

	for (const item of context.messages) {
		if (item.role === "system") {
			const text = contentText(item.content);
			if (text) systemText.push(text);
			for (const [name, value] of Object.entries(item.sections ?? {})) {
				if (value === null) sections.delete(name);
				else sections.set(name, value);
			}
			for (const tool of item.toolsAdded ?? []) tools.set(tool.name, tool);
			for (const tool of item.toolsRemoved ?? []) tools.delete(tool.name);
			continue;
		}

		if (item.role === "toolResult") {
			historyHasTools = true;
			toolResults.push({
				toolResult: {
					toolUseId: item.toolCallId,
					status: item.isError ? "error" : "success",
					content: item.content.map((block) => block.type === "text" ? { text: block.text } : bedrockImage(block)),
				},
			});
			continue;
		}

		flushToolResults();
		if (item.role === "user") {
			const content = typeof item.content === "string"
				? [{ text: item.content }]
				: item.content.map((block) => block.type === "text"
					? { text: block.text }
					: bedrockImage(block));
			if (content.length) messages.push({ role: "user", content });
			continue;
		}

		if (item.role === "assistant") {
			const content: Record<string, unknown>[] = [];
			for (const block of item.content) {
				if (block.type === "text") content.push({ text: block.text });
				else if (block.type === "toolCall") {
					historyHasTools = true;
					content.push({ toolUse: { toolUseId: block.id, name: block.name, input: block.arguments } });
				}
			}
			if (content.length) messages.push({ role: "assistant", content });
			continue;
		}

	}
	flushToolResults();

	const system = [...systemText, ...sections.values()].filter(Boolean);
	const request: Record<string, unknown> = {
		messages,
		inferenceConfig: {
			maxTokens: options.maxTokens ?? model.maxTokens,
			...(options.temperature === undefined ? {} : { temperature: options.temperature }),
		},
	};
	if (system.length) request.system = system.map((text) => ({ text }));
	const toolChoice = requestedToolChoice("toolChoice" in options ? options.toolChoice : undefined);
	// Converse has no "none" and rejects toolUse/toolResult history without toolConfig, so "none"
	// over a tool-using transcript sends the tools with no toolChoice (shortcut: the model may still call one).
	if (tools.size && (toolChoice || historyHasTools)) {
		request.toolConfig = {
			tools: [...tools.values()].map((tool) => ({
				toolSpec: {
					name: tool.name,
					description: tool.description,
					inputSchema: { json: jsonObject(tool.parameters, `tool schema "${tool.name}"`) },
				},
			})),
			...(toolChoice ? { toolChoice } : {}),
		};
	}
	return request;
}

function requestedToolChoice(
	choice: unknown,
): { auto: Record<string, never> } | { any: Record<string, never> } | { tool: { name: string } } | undefined {
	if (choice === undefined || choice === "auto") return { auto: {} };
	if (choice === "none") return undefined;
	if (choice === "any") return { any: {} };
	if (typeof choice === "object" && choice !== null && !Array.isArray(choice)) {
		const value = choice as Record<string, unknown>;
		if (value.type === "tool" && typeof value.name === "string") return { tool: { name: value.name } };
	}
	throw new Error(`unsupported Amazon Bedrock tool choice: ${String(choice)}`);
}

function appendContent(stream: AssistantMessageEventStream, message: AssistantMessage, block: Record<string, unknown>): void {
	if (typeof block.text === "string") {
		const text = block.text;
		const content = { type: "text" as const, text: "" };
		const contentIndex = message.content.push(content) - 1;
		stream.push({ type: "text_start", contentIndex, partial: message });
		content.text = text;
		stream.push({ type: "text_delta", contentIndex, delta: text, partial: message });
		stream.push({ type: "text_end", contentIndex, content: text, partial: message });
		return;
	}

	if (block.toolUse !== undefined) {
		const toolUse = asRecord(block.toolUse, "toolUse");
		if (typeof toolUse.toolUseId !== "string" || typeof toolUse.name !== "string") {
			throw new Error("Amazon Bedrock returned an invalid tool call");
		}
		const toolCall: ToolCall = {
			type: "toolCall",
			id: toolUse.toolUseId,
			name: toolUse.name,
			arguments: jsonObject(toolUse.input, `arguments for tool "${toolUse.name}"`),
		};
		const contentIndex = message.content.push(toolCall) - 1;
		stream.push({ type: "toolcall_start", contentIndex, partial: message });
		stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(toolCall.arguments), partial: message });
		stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
		return;
	}

	throw new Error("Amazon Bedrock returned an unsupported content block");
}

function bedrockImage(image: ImageContent): Record<string, unknown> {
	const format = ({ "image/jpeg": "jpeg", "image/png": "png", "image/gif": "gif", "image/webp": "webp" } as Record<string, string>)[image.mimeType];
	if (!format) throw new Error(`Amazon Bedrock does not support image type ${image.mimeType}`);
	return { image: { format, source: { bytes: image.data } } };
}

function contentText(content: string | { type: "text"; text: string }[]): string {
	return typeof content === "string" ? content : content.map((block) => block.text).join("\n");
}

function jsonObject(value: unknown, label: string): JsonObject {
	let parsed: unknown;
	try {
		parsed = JSON.parse(JSON.stringify(value));
	} catch {
		throw new Error(`${label} must be a JSON object`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`${label} must be a JSON object`);
	}
	return parsed as JsonObject;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`invalid ${label}`);
	return value as Record<string, unknown>;
}

function nonNegativeNumber(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new Error(`Amazon Bedrock response has invalid ${label}`);
	}
	return value;
}

function usageFor(model: Model<typeof BEDROCK_API>, input: number, output: number): Usage {
	const usage: Usage = {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	usage.cost = calculateCost(model, usage);
	return usage;
}

function newAssistantMessage(model: Model<typeof BEDROCK_API>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: BEDROCK_API,
		provider: BEDROCK_PROVIDER,
		model: model.id,
		usage: usageFor(model, 0, 0),
		stopReason: "pending",
		timestamp: Date.now(),
	};
}
