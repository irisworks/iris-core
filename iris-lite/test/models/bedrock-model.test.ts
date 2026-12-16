import { describe, expect, it } from "vitest";
import { bedrockModels } from "../../src/models/bedrock-model";

describe("Bedrock model lane", () => {
	it("sends Converse requests with bearer auth and maps tool calls back to Pi", async () => {
		let requestUrl = "";
		let requestInit: RequestInit | undefined;
		const { models, model } = bedrockModels({
			modelId: "us.anthropic.claude-sonnet-4-6",
			region: "eu-west-1",
			apiKey: async () => "bedrock-test-key",
			fetch: async (input, init) => {
				requestUrl = String(input);
				requestInit = init;
				return Response.json({
					output: {
						message: {
							role: "assistant",
							content: [
								{ text: "I will inspect that." },
								{ toolUse: { toolUseId: "tool-1", name: "read", input: { path: "notes.txt" } } },
							],
						},
					},
					stopReason: "tool_use",
					usage: { inputTokens: 17, outputTokens: 8 },
				});
			},
		});
		const registeredModel = models.getModel(model.provider, model.id);
		expect(registeredModel).toBeDefined();
		const reply = await models.completeSimple(registeredModel!, {
			systemPrompt: "Be helpful.",
			messages: [{ role: "user", content: "Read my notes.", timestamp: 1 }],
			tools: [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } }],
		});

		expect(requestUrl).toBe("https://bedrock-runtime.eu-west-1.amazonaws.com/model/us.anthropic.claude-sonnet-4-6/converse");
		expect(new Headers(requestInit?.headers).get("authorization")).toBe("Bearer bedrock-test-key");
		const payload: unknown = JSON.parse(String(requestInit?.body));
		expect(payload).toMatchObject({
			system: [{ text: "Be helpful." }],
			messages: [{ role: "user", content: [{ text: "Read my notes." }] }],
			toolConfig: { tools: [{ toolSpec: { name: "read" } }] },
		});
		expect(reply.stopReason).toBe("toolUse");
		expect(reply.usage).toMatchObject({ input: 17, output: 8, totalTokens: 25 });
		expect(reply.content).toEqual([
			{ type: "text", text: "I will inspect that." },
			{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "notes.txt" } },
		]);
	});

	it("preserves tool results in the following Converse turn", async () => {
		let payload: unknown;
		const { models, model } = bedrockModels({
			apiKey: async () => "key",
			fetch: async (_input, init) => {
				payload = JSON.parse(String(init?.body)) as unknown;
				return Response.json({
					output: { message: { role: "assistant", content: [{ text: "Done." }] } },
					stopReason: "end_turn",
					usage: { inputTokens: 2, outputTokens: 1 },
				});
			},
		});
		await models.completeSimple(models.getModel(model.provider, model.id)!, {
			messages: [
				{ role: "user", content: "Read the file.", timestamp: 1 },
				{
					role: "assistant",
					provider: "amazon-bedrock",
					api: "bedrock-converse-stream",
					model: model.id,
					content: [
						{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "notes.txt" } },
						{ type: "toolCall", id: "tool-2", name: "read", arguments: { path: "todo.txt" } },
					],
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse",
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "tool-1",
					toolName: "read",
					content: [{ type: "text", text: "file contents" }],
					isError: false,
					timestamp: 3,
				},
				{
					role: "toolResult",
					toolCallId: "tool-2",
					toolName: "read",
					content: [{ type: "text", text: "todo contents" }],
					isError: false,
					timestamp: 4,
				},
			],
		});

		expect(payload).toMatchObject({
			messages: [
				{ role: "user", content: [{ text: "Read the file." }] },
				{
					role: "assistant",
					content: [
						{ toolUse: { toolUseId: "tool-1", name: "read", input: { path: "notes.txt" } } },
						{ toolUse: { toolUseId: "tool-2", name: "read", input: { path: "todo.txt" } } },
					],
				},
				{
					role: "user",
					content: [
						{ toolResult: { toolUseId: "tool-1", status: "success", content: [{ text: "file contents" }] } },
						{ toolResult: { toolUseId: "tool-2", status: "success", content: [{ text: "todo contents" }] } },
					],
				},
			],
		});
	});

	it("omits tool configuration when a simple request forbids tools", async () => {
		let payload: unknown;
		const { models, model } = bedrockModels({
			apiKey: async () => "key",
			fetch: async (_input, init) => {
				payload = JSON.parse(String(init?.body)) as unknown;
				return Response.json({
					output: { message: { role: "assistant", content: [{ text: "No tools." }] } },
					stopReason: "end_turn",
					usage: { inputTokens: 1, outputTokens: 1 },
				});
			},
		});
		await models.completeSimple(
			models.getModel(model.provider, model.id)!,
			{
				messages: [{ role: "user", content: "Answer without tools.", timestamp: 1 }],
				tools: [{ name: "read", description: "Read a file", parameters: { type: "object" } }],
			},
			{ toolChoice: "none" },
		);

		expect(payload).not.toHaveProperty("toolConfig");
	});

	it("keeps toolConfig, without a toolChoice, when toolChoice is none over a tool-using transcript", async () => {
		let payload: Record<string, unknown> = {};
		const { models, model } = bedrockModels({
			apiKey: async () => "key",
			fetch: async (_input, init) => {
				payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return Response.json({
					output: { message: { role: "assistant", content: [{ text: "Done." }] } },
					stopReason: "end_turn",
					usage: { inputTokens: 1, outputTokens: 1 },
				});
			},
		});
		const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		await models.completeSimple(
			models.getModel(model.provider, model.id)!,
			{
				messages: [
					{ role: "user", content: "Read it.", timestamp: 1 },
					{
						role: "assistant",
						content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }],
						api: "bedrock-converse-stream",
						provider: model.provider,
						model: model.id,
						usage,
						stopReason: "toolUse",
						timestamp: 2,
					},
					{ role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 },
				],
				tools: [{ name: "read", description: "Read a file", parameters: { type: "object" } }],
			},
			{ toolChoice: "none" },
		);

		expect(payload.toolConfig).toMatchObject({ tools: [{ toolSpec: { name: "read" } }] });
		expect(payload.toolConfig).not.toHaveProperty("toolChoice");
	});

	it("maps Bedrock-specific any and named tool choices", async () => {
		const payloads: unknown[] = [];
		const { models, model } = bedrockModels({
			apiKey: async () => "key",
			fetch: async (_input, init) => {
				payloads.push(JSON.parse(String(init?.body)) as unknown);
				return Response.json({
					output: { message: { role: "assistant", content: [{ text: "Done." }] } },
					stopReason: "end_turn",
					usage: { inputTokens: 1, outputTokens: 1 },
				});
			},
		});
		const registeredModel = models.getModel(model.provider, model.id)!;
		const context = {
			messages: [{ role: "user" as const, content: "Use a tool.", timestamp: 1 }],
			tools: [{ name: "read", description: "Read a file", parameters: { type: "object" } }],
		};
		await models.complete(registeredModel, context, { toolChoice: "any" });
		await models.complete(registeredModel, context, { toolChoice: { type: "tool", name: "read" } });

		expect(payloads).toMatchObject([
			{ toolConfig: { toolChoice: { any: {} } } },
			{ toolConfig: { toolChoice: { tool: { name: "read" } } } },
		]);
	});

	it("surfaces Bedrock errors without leaking the API key", async () => {
		const { models, model } = bedrockModels({
			apiKey: async () => "never-echo-this",
			fetch: async () => new Response("Access denied", { status: 403 }),
		});
		const reply = await models.completeSimple(models.getModel(model.provider, model.id)!, {
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});

		expect(reply.stopReason).toBe("error");
		expect(reply.errorMessage).toContain("HTTP 403");
		expect(reply.errorMessage).not.toContain("never-echo-this");
	});

	it("rejects malformed regions rather than building an invalid endpoint", () => {
		expect(() => bedrockModels({ region: "eu-west-1/path", apiKey: async () => "key" })).toThrow("invalid Amazon Bedrock region");
	});
});
