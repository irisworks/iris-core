import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { irisRegistry } from "../src/iris-registry";
import { stubModels } from "../src/stub-model";

// Opens a real Harness (in-memory storage) on the stub model, like IrisChannel does.
async function open(state: { transport: string; override?: string }) {
	const stub = stubModels();
	const registry = irisRegistry({
		transportId: () => state.transport,
		constitutionOverride: async () => state.override,
	});
	const harness = await Harness.open(new MemoryStorage(), { models: stub.models, registry }, ctx);
	const root = await harness.root(ctx, { agent: { model: { provider: stub.model.provider, modelId: stub.model.id } } });
	return {
		async turn(text: string) {
			const submission = await root.submit({ type: "input", content: text }, ctx);
			expect((await submission.wait(ctx)).status).toBe("done");
		},
		// The text of every system entry, oldest first.
		async systemTexts() {
			const page = await root.entries({}, 100, undefined, ctx);
			return [...page.items] // newest first
				.reverse()
				.filter((entry) => entry.kind === "pi.system")
				.map((entry) => JSON.stringify(entry.model));
		},
		close: () => harness.close(ctx),
	};
}

describe("iris extension", () => {
	it("puts the constitution and channel in the system prompt, once", async () => {
		const t = await open({ transport: "api" });
		await t.turn("hello");
		const [system, ...rest] = await t.systemTexts();
		expect(system).toContain("You are **Iris**");
		expect(system).toContain("Iris Lite API");
		expect(rest).toEqual([]);

		await t.turn("again");
		expect(await t.systemTexts()).toHaveLength(1); // unchanged sections add no entry
		await t.close();
	});

	it("uses the Telegram profile for a telegram conversation", async () => {
		const t = await open({ transport: "telegram" });
		await t.turn("hello");
		expect((await t.systemTexts())[0]).toContain("Telegram Formatting");
		await t.close();
	});

	it("lets the workspace override win, and adds an entry only when it changes", async () => {
		const state: { transport: string; override?: string } = { transport: "api", override: "You are Pip." };
		const t = await open(state);
		await t.turn("hello");
		const [system] = await t.systemTexts();
		expect(system).toContain("You are Pip.");
		expect(system).not.toContain("You are **Iris**");

		state.override = "  "; // blank counts as unset
		await t.turn("again");
		const texts = await t.systemTexts();
		expect(texts).toHaveLength(2);
		expect(texts[1]).toContain("You are **Iris**");
		await t.close();
	});
});
