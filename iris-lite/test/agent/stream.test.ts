import { describe, expect, it } from "vitest";
import { diffView, formatSse, redactEvent, SSE_PING } from "../../src/agent/stream";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";

function view(overrides: Partial<ConversationView>): ConversationView {
	return { conversation: {} as never, entries: [], docs: {}, ...overrides };
}

describe("diffView", () => {
	it("emits a status event when a run starts", () => {
		const before = view({});
		const after = view({ docs: { "pi.live": { run: { taskId: 1 } } } });
		expect(diffView(before, after)).toContainEqual({ kind: "status", data: { status: "running" } });
	});

	it("emits a status event when a run ends, with the failure reason if it failed", () => {
		const before = view({ docs: { "pi.live": { run: { taskId: 1 } } } });
		const ended = view({ docs: {} });
		expect(diffView(before, ended)).toContainEqual({ kind: "status", data: { status: "idle" } });

		const failed = view({ docs: { "pi.live": { runFailure: { reason: "model_error" } } } });
		expect(diffView(before, failed)).toContainEqual({ kind: "status", data: { status: "failed", reason: "model_error" } });
	});

	it("carries the failure's own detail, when it has one (IRIS-329)", () => {
		const before = view({ docs: { "pi.live": { run: { taskId: 1 } } } });
		const failed = view({ docs: { "pi.live": { runFailure: { reason: "model_error", detail: "model_unknown: unknown model \"x\" for openai" } } } });
		expect(diffView(before, failed)).toContainEqual({
			kind: "status",
			data: { status: "failed", reason: "model_error", detail: 'model_unknown: unknown model "x" for openai' },
		});
	});

	it("emits a thinking delta as the content grows", () => {
		const before = view({ docs: { "pi.live": { generation: { message: { content: [{ type: "thinking", thinking: "Hmm" }] } } } } });
		const after = view({ docs: { "pi.live": { generation: { message: { content: [{ type: "thinking", thinking: "Hmm, let me" }] } } } } });
		expect(diffView(before, after)).toContainEqual({ kind: "thinking", data: { delta: ", let me" } });
	});

	it("emits a tool event for a changed tool slot, and a file event for a file tool", () => {
		const before = view({ docs: { "pi.live": { tools: [{ callId: "c1", name: "bash", status: "pending" }] } } });
		const running = view({ docs: { "pi.live": { tools: [{ callId: "c1", name: "bash", status: "running" }] } } });
		expect(diffView(before, running)).toContainEqual({ kind: "tool", data: { name: "bash", status: "running", output: undefined } });

		const fileAfter = view({ docs: { "pi.live": { tools: [{ callId: "c2", name: "write", status: "done" }] } } });
		expect(diffView(view({}), fileAfter)).toContainEqual({ kind: "file", data: { name: "write", status: "done", output: undefined } });
	});

	it("does not re-emit a tool event for an unchanged slot", () => {
		const slot = { callId: "c1", name: "bash", status: "running", output: "x" };
		const before = view({ docs: { "pi.live": { tools: [slot] } } });
		const after = view({ docs: { "pi.live": { tools: [{ ...slot }] } } });
		expect(diffView(before, after)).toEqual([]);
	});

	it("emits a final event for a newly appended assistant entry, not for entries already seen", () => {
		const assistantEntry = {
			id: 2,
			conversationId: 1,
			kind: "pi.assistant",
			model: [{ role: "assistant" as const, content: [{ type: "text" as const, text: "hi there" }] }],
		} as unknown as EntryRecord;
		const before = view({ entries: [] });
		const after = view({ entries: [assistantEntry] });
		expect(diffView(before, after)).toContainEqual({ kind: "final", data: { text: "hi there" } });

		// Seen already - no duplicate event on the next diff.
		expect(diffView(after, after)).toEqual([]);
	});

	it("ignores a new entry with no assistant-role model content", () => {
		const userEntry = {
			id: 2,
			conversationId: 1,
			kind: "pi.user",
			model: [{ role: "user" as const, content: "hi", timestamp: 0 }],
		} as unknown as EntryRecord;
		expect(diffView(view({}), view({ entries: [userEntry] }))).toEqual([]);
	});

	// IRIS-322: a tool-call-only assistant entry (no text content yet) is a real new entry, but not
	// an answer. A client that treats "final" as "the turn is over" would otherwise stop early.
	it("does not emit a final event for a new assistant entry with no text (a tool-call-only round)", () => {
		const toolCallEntry = {
			id: 2,
			conversationId: 1,
			kind: "pi.assistant",
			model: [{ role: "assistant" as const, content: [{ type: "tool_use" as const, id: "c1", name: "bash", input: {} }] }],
		} as unknown as EntryRecord;
		expect(diffView(view({}), view({ entries: [toolCallEntry] }))).toEqual([]);
	});

	// IRIS-322: priming the stream's diff baseline with the current view on connect (rather than
	// undefined) means every entry already in next.entries at that point is treated as "already
	// seen" - the same path diffView already takes for a reconnect that catches up. No separate
	// reset-handling is needed here: a reset doesn't remove entries from the view (see
	// resetConversation's doc comment), so entries from before a reset are "already seen" too.
	it("emits nothing for entries already present when first primed - a first connect with existing history", () => {
		const priorEntry = {
			id: 2,
			conversationId: 1,
			kind: "pi.assistant",
			model: [{ role: "assistant" as const, content: [{ type: "text" as const, text: "banana" }] }],
		} as unknown as EntryRecord;
		const existing = view({ entries: [priorEntry] });
		// A connection primed with the current view as its baseline (what streamEvents now does)
		// sees no events for what was already there.
		expect(diffView(existing, existing)).toEqual([]);
	});
});

describe("formatSse", () => {
	it("encodes an event as the SSE event/data pair", () => {
		expect(formatSse({ kind: "final", data: { text: "hi" } })).toBe('event: final\ndata: {"text":"hi"}\n\n');
	});
});

describe("SSE_PING", () => {
	it("is a comment line, not a named event", () => {
		expect(SSE_PING).toBe(":ping\n\n");
	});
});

describe("redactEvent", () => {
	const mask = (t: string) => t.replaceAll("ghp_secret99", "[X]");

	it("masks every string in the data, nested, and leaves the rest alone", () => {
		const event = { kind: "tool" as const, data: { name: "service_fetch", output: 'a "ghp_secret99"\n', nested: [{ reason: "ghp_secret99" }], n: 1 } };
		expect(redactEvent(event, mask)).toEqual({ kind: "tool", data: { name: "service_fetch", output: 'a "[X]"\n', nested: [{ reason: "[X]" }], n: 1 } });
	});

	it("masks a value that JSON escaping would otherwise hide from a string match", () => {
		const out = formatSse(redactEvent({ kind: "final", data: { text: 'say "ghp_secret99"\nnow' } }, mask));
		expect(out).not.toContain("ghp_secret99");
	});
});
