import { describe, expect, it } from "vitest";
import { toHistory } from "../../src/agent/messages";
import type { EntryRecord } from "@earendil-works/pi-durable";

function entry(id: number, model: unknown): EntryRecord {
	return { id, conversationId: 1, kind: "x", model } as unknown as EntryRecord;
}

describe("toHistory", () => {
	it("maps a user and an assistant entry into core's log.jsonl shape", () => {
		const entries = [
			entry(1, [{ role: "user", content: "hi", timestamp: 1000 }]),
			entry(2, [{ role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 2000 }]),
		];
		expect(toHistory(entries)).toEqual([
			{ date: new Date(1000).toISOString(), ts: "1", user: "user", text: "hi", attachments: [], isBot: false },
			{ date: new Date(2000).toISOString(), ts: "2", user: "bot", text: "hello", attachments: [], isBot: true },
		]);
	});

	it("ignores entries with no model content, and system/tool-result messages", () => {
		const entries = [
			entry(1, undefined),
			entry(2, [{ role: "system", content: "be nice", timestamp: 0 }]),
			entry(3, [{ role: "toolResult", content: [], timestamp: 0 }]),
		];
		expect(toHistory(entries)).toEqual([]);
	});

	it("joins multi-block assistant text content", () => {
		const entries = [entry(1, [{ role: "assistant", content: [{ type: "text", text: "a" }, { type: "thinking", thinking: "skip" }, { type: "text", text: "b" }], timestamp: 0 }])];
		expect(toHistory(entries)[0].text).toBe("ab");
	});

	// IRIS-324: a leaked Harmony-format special token (Workers AI's gpt-oss lane) must not
	// reach the API history as raw, broken-looking text.
	it("strips a leaked Harmony-format special token", () => {
		const entries = [entry(1, [{ role: "assistant", content: [{ type: "text", text: "<|start|>assistant<|channel|>final<|message|>Hi there" }], timestamp: 0 }])];
		expect(toHistory(entries)[0].text).toBe("assistantfinalHi there");
	});
});
