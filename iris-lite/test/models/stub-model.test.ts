import { describe, expect, it } from "vitest";
import { stubModels } from "../../src/models/stub-model";

describe("stubModels", () => {
	it("answers with the scripted reply, no provider key needed", async () => {
		const { models, model } = stubModels();
		const reply = await models.completeSimple(models.getModel(model.provider, model.id)!, {
			messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
		});
		expect(reply.content).toEqual([{ type: "text", text: "Hello from the Iris Lite stub model." }]);
	});

	it("answers every turn, not only the first", async () => {
		const { models, model } = stubModels();
		const target = models.getModel(model.provider, model.id)!;
		for (let turn = 0; turn < 3; turn++) {
			const reply = await models.completeSimple(target, {
				messages: [{ role: "user", content: `turn ${turn}`, timestamp: Date.now() }],
			});
			expect(reply.stopReason).toBe("stop");
			expect(reply.content).toEqual([{ type: "text", text: "Hello from the Iris Lite stub model." }]);
		}
	});

	it('answers "echo: <text>" with <text>, so a test can make the model repeat a value', async () => {
		const { models, model } = stubModels();
		const reply = await models.completeSimple(models.getModel(model.provider, model.id)!, {
			messages: [{ role: "user", content: "echo: ghp_abc12345", timestamp: Date.now() }],
		});
		expect(reply.content).toEqual([{ type: "text", text: "ghp_abc12345" }]);
	});

	it('answers "empty-answer" with no text, so a test can reproduce IRIS-347\'s symptom', async () => {
		const { models, model } = stubModels();
		const reply = await models.completeSimple(models.getModel(model.provider, model.id)!, {
			messages: [{ role: "user", content: "empty-answer", timestamp: Date.now() }],
		});
		expect(reply.content.filter((c) => c.type === "text" && c.text !== "")).toEqual([]);
	});
});
