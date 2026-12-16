// M1.8's required pre-build spike: does a Pi session's reset() genuinely stop
// the model from seeing pre-reset entries, and does GET /sessions/:id/history
// also stop at the reset marker? Ported from the old test/workerd/
// run-reset-isolation.mjs script (M1.10) - now exercised over the real HTTP
// routes (message/history), which didn't exist yet when the spike was first
// written.
//
// The stub model answers the same scripted text regardless of input, so this
// checks what was actually STORED, not what it replied: EntryRecord.model is
// literally defined as "messages contributed to model context", so if
// history excludes the pre-reset fact, so does whatever Pi builds the next
// request from.
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness";

describe("reset isolation, over the real HTTP routes", () => {
	let harness: Harness;
	afterEach(() => harness?.dispose());

	it("never lets a turn after reset see a fact from before it", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();

		// A distinctive fact, before reset.
		await harness.sendMessage(id, "The secret word is XYLOPHONE-42.", { operationId: "op-1" });
		const beforeReset = await harness.readHistory(id);
		expect(beforeReset.history.some((e) => e.text.includes("XYLOPHONE-42"))).toBe(true);

		await harness.callRoute(`/sessions/${id}/reset`, { method: "POST" });

		// The reset marker entry itself has no user/assistant message, so history already excludes it.
		const afterReset = await harness.readHistory(id);
		expect(afterReset.history.some((e) => e.text.includes("XYLOPHONE-42"))).toBe(false);

		// A new turn after reset - the stub always answers the same text regardless of input, so
		// the real check is the HISTORY after this turn: only the new turn's own entries, never the
		// pre-reset fact.
		await harness.sendMessage(id, "What was the secret word?", { operationId: "op-2" });
		const afterSecondTurn = await harness.readHistory(id);
		expect(afterSecondTurn.history.some((e) => e.text.includes("XYLOPHONE-42"))).toBe(false);
	});
});
