import { describe, expect, it } from "vitest";
import { stubModels } from "../src/stub-model";

describe("stubModels", () => {
	it("answers with the scripted reply, no provider key needed", async () => {
		const { models, model } = stubModels();
		const reply = await models.completeSimple(models.getModel(model.provider, model.id)!, {
			messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
		});
		expect(reply.content).toEqual([{ type: "text", text: "Hello from the Iris Lite stub model." }]);
	});
});
