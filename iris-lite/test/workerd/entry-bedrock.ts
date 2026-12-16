import { bedrockModels } from "../../src/models/bedrock-model";

export default {
	async fetch(): Promise<Response> {
		let requestUrl = "";
		let bearerAuth = false;
		const { models, model } = bedrockModels({
			modelId: "us.anthropic.claude-sonnet-4-6",
			region: "us-west-2",
			apiKey: async () => "workerd-test-token",
			fetch: async (input, init) => {
				requestUrl = String(input);
				bearerAuth = new Headers(init?.headers).get("authorization") === "Bearer workerd-test-token";
				return Response.json({
					output: { message: { role: "assistant", content: [{ text: "Bedrock lane works in workerd." }] } },
					stopReason: "end_turn",
					usage: { inputTokens: 4, outputTokens: 6 },
				});
			},
		});
		const reply = await models.completeSimple(models.getModel(model.provider, model.id)!, {
			messages: [{ role: "user", content: "Check the Worker runtime.", timestamp: 1 }],
		});
		return Response.json({ requestUrl, bearerAuth, stopReason: reply.stopReason, text: reply.content });
	},
};
