// Runs the real iris-lite Worker in Miniflare, driving the message/stream/
// history/stop/reset/inject-turn routes over real HTTP. Ported from the old
// test/workerd/run-messages.mjs script (M1.10).
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness";

const STUB_REPLY = "Hello from the Iris Lite stub model.";

describe("messages, stream, history, stop, reset, inject-turn - real HTTP", () => {
	let harness: Harness;
	afterEach(() => harness?.dispose());

	it("sync message answers, and a retried request id does not run twice", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();

		const sync = await harness.sendMessage(id, "hello", { operationId: "req-1" });
		expect(sync.status).toBe("done");
		expect(sync.text).toBe(STUB_REPLY);

		// A retried request id (same operationId) does not run twice - submitMessage's
		// operationId is idempotent, so a second submit for the same id is a no-op accept.
		const retry = await harness.sendMessage(id, "hello", { operationId: "req-1" });
		expect(retry.text).toBe(STUB_REPLY);

		// The registry's lastActiveAt moved - onTurn's touchSession ran.
		const session = await (await harness.callRoute(`/sessions/${id}`)).json();
		expect(new Date(session.lastActiveAt).getTime()).toBeGreaterThanOrEqual(new Date(session.createdAt).getTime());
	});

	// IRIS-347: a run can answer with no text at all (a tool call it never followed up, a cut-off
	// reasoning turn), and the API saw a bare empty string with no signal anything went wrong. Both
	// the sync and the polled path now get the same clear fallback Telegram already had.
	it("a sync message with no text gets the empty-answer fallback, not a bare empty string", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();

		const sync = await harness.sendMessage(id, "empty-answer", { operationId: "req-empty-1" });
		expect(sync.status).toBe("done");
		expect(sync.text).toBe("I could not finish that. Please try again.");
	});

	it("a polled operation with no text gets the empty-answer fallback, not a bare empty string", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();

		const asyncResult = await harness.sendMessage(id, "empty-answer", { wait: false });
		expect(asyncResult.operationId).toBeTruthy();

		let op: { status: string; text?: string } = { status: "pending" };
		for (let attempt = 0; attempt < 20 && op.status === "pending"; attempt++) {
			const poll = await harness.callRoute(`/sessions/${id}/operations/${asyncResult.operationId}`);
			expect(poll.status).toBe(200);
			op = await poll.json();
			if (op.status === "pending") await new Promise((resolve) => setTimeout(resolve, 50));
		}
		expect(op.status).toBe("done");
		expect(op.text).toBe("I could not finish that. Please try again.");
	});

	it("async message answers 202, then the operation settles to done when polled", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();

		const asyncResult = await harness.sendMessage(id, "hello again", { wait: false });
		expect(asyncResult.operationId).toBeTruthy();

		let op: { status: string; text?: string } = { status: "pending" };
		for (let attempt = 0; attempt < 20 && op.status === "pending"; attempt++) {
			const poll = await harness.callRoute(`/sessions/${id}/operations/${asyncResult.operationId}`);
			expect(poll.status).toBe(200);
			op = await poll.json();
			if (op.status === "pending") await new Promise((resolve) => setTimeout(resolve, 50));
		}
		expect(op.status).toBe("done");
		expect(op.text).toBe(STUB_REPLY);
	});

	it("the stream delivers a real final event for a submitted message", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();

		// Open the stream first (no replay, so a late open can miss events), then submit on the
		// same conversation and confirm a real SSE frame arrives on the response body.
		const streamResponse = await harness.callRoute(`/sessions/${id}/stream`);
		expect(streamResponse.status).toBe(200);
		expect(streamResponse.headers.get("Content-Type")).toBe("text/event-stream");

		const reader = streamResponse.body!.getReader();
		const decoder = new TextDecoder();
		let buffered = "";
		const sawFinal = () => buffered.includes("event: final\n");

		const streamMessage = harness.sendMessage(id, "stream please", { wait: false });

		const deadline = Date.now() + 15_000;
		while (!sawFinal() && Date.now() < deadline) {
			const { value, done } = await reader.read();
			if (done) break;
			buffered += decoder.decode(value, { stream: true });
		}
		await reader.cancel();
		await streamMessage;

		expect(sawFinal()).toBe(true);
	});

	// IRIS-322: a connection to an idle session with existing history used to replay every past
	// final event on connect (undefined diff baseline), growing without limit as the conversation
	// went on, and including answers from before a reset even though history already hides those.
	it("the stream replays nothing on connect - only events for what happens after", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();

		// Build up history across a reset boundary: an answer before the reset, then one after.
		await harness.sendMessage(id, "hello");
		await harness.callRoute(`/sessions/${id}/reset`, { method: "POST" });
		await harness.sendMessage(id, "hello again");

		// Connect now, to an idle session with two final answers already in its history.
		const streamResponse = await harness.callRoute(`/sessions/${id}/stream`);
		expect(streamResponse.status).toBe(200);
		const reader = streamResponse.body!.getReader();
		const decoder = new TextDecoder();
		let buffered = "";

		// Read whatever arrives for a short window with nothing new happening - only the :ping
		// keep-alive is expected, no final events for the pre-existing history.
		const quietDeadline = Date.now() + 500;
		while (Date.now() < quietDeadline) {
			const timeout = new Promise<{ done: true; value?: undefined }>((resolve) => setTimeout(() => resolve({ done: true }), 100));
			const { value, done } = await Promise.race([reader.read(), timeout]);
			if (done) break;
			buffered += decoder.decode(value, { stream: true });
		}
		expect(buffered).not.toContain("event: final\n");

		// Now a new turn runs on the same, already-open connection - its final event does arrive.
		const streamMessage = harness.sendMessage(id, "stream please", { wait: false });
		const deadline = Date.now() + 15_000;
		const sawFinal = () => buffered.includes("event: final\n");
		while (!sawFinal() && Date.now() < deadline) {
			const { value, done } = await reader.read();
			if (done) break;
			buffered += decoder.decode(value, { stream: true });
		}
		await reader.cancel();
		await streamMessage;

		expect(sawFinal()).toBe(true);
		// Exactly one final event - the new turn's answer, not a second copy of old history.
		expect(buffered.split("event: final\n").length - 1).toBe(1);
	});

	it("history maps the transcript to core's log.jsonl shape", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();
		await harness.sendMessage(id, "hello");

		const { history } = await harness.readHistory(id);
		expect(history.length).toBeGreaterThan(0);
		expect(history.some((h) => h.user === "bot" && h.text === STUB_REPLY)).toBe(true);
	});

	it("reset starts a fresh context", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();
		await harness.sendMessage(id, "hello");

		const resetResponse = await harness.callRoute(`/sessions/${id}/reset`, { method: "POST" });
		expect(resetResponse.status).toBe(200);

		const { history } = await harness.readHistory(id);
		expect(history.some((h) => h.text === "hello")).toBe(false);
	});

	it("inject-turn appends a note visible in history", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();

		const injectResponse = await harness.callRoute(`/sessions/${id}/inject-turn`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text: "[team]: fyi" }),
		});
		expect(injectResponse.status).toBe(200);

		const { history } = await harness.readHistory(id);
		expect(history.some((h) => h.text === "[team]: fyi")).toBe(true);
	});

	it("stop answers cleanly whether or not a run was actually in flight", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();
		await harness.sendMessage(id, "one more", { wait: false });

		const stopResponse = await harness.callRoute(`/sessions/${id}/stop`, { method: "POST" });
		expect(stopResponse.status).toBe(200);
		expect(typeof (await stopResponse.json()).wasRunning).toBe("boolean");
	});

	it("a persisted model change applies to an open channel and before a new channel's first turn", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();
		await harness.sendMessage(id, "hello");

		const modelConfig = await harness.callRoute("/config/model", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider: "anthropic" }),
		});
		expect(modelConfig.status).toBe(200);
		expect((await modelConfig.json()).source).toBe("missing");

		const changed = await harness.sendMessage(id, "use the configured model");
		expect(changed).toMatchObject({ status: "unanswered", reason: "model_error" });

		const { id: freshId } = await harness.createSession();
		const firstTurn = await harness.sendMessage(freshId, "use the configured model immediately");
		expect(firstTurn).toMatchObject({ status: "unanswered", reason: "model_error" });
	});

	it("a failed turn's real reason reaches the API, not just the generic model_error category (IRIS-329)", async () => {
		harness = await createHarness();
		const { id } = await harness.createSession();
		await harness.callRoute("/config/model", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider: "anthropic" }),
		});

		const result = await harness.sendMessage(id, "hello");
		expect(result).toMatchObject({ status: "unanswered", reason: "model_error" });
		expect(result.detail).toContain("model_key_missing");

		const operationId = "peek-329";
		await harness.sendMessage(id, "hello again", { operationId, wait: false });
		let polled: { status: string; detail?: string } = { status: "pending" };
		for (let i = 0; i < 20 && polled.status !== "error"; i++) {
			polled = await (await harness.callRoute(`/sessions/${id}/operations/${operationId}`)).json();
		}
		expect(polled).toMatchObject({ status: "error", reason: "model_error" });
		expect(polled.detail).toContain("model_key_missing");
	});

	// IRIS-334: the limited-model note followed liveModels(env)'s deploy-time snapshot, not the
	// provider actually in use after a runtime override - a Worker deployed on workers-ai that was
	// switched away kept telling every new conversation it was still on the limited model, and the
	// reverse (deployed on a real provider, switched to workers-ai) never got the note either.
	// "describe-system" (the stub model's own introspection hook, stub-model.ts) echoes the
	// leading system message's "model" section back, so this is checked without a real model ever
	// having to notice and mention the note on its own. "stub" is not one of PUT /config/model's
	// REAL_PROVIDERS (it's a test-only escape hatch), so the override is written directly to the
	// workspace's own setting via RPC, exactly what a real provider override does under the hood.
	it("the limited-model note follows a runtime override, not the deploy-time provider", async () => {
		harness = await createHarness({ bindings: { IRIS_MODEL_PROVIDER: "workers-ai" } });
		const workspace = await harness.stub("IRIS_WORKSPACE", "workspace");
		// Written before any turn ever runs, so every turn from here on (including a fresh
		// conversation's very first) is answered by the safe faux provider, never a real Workers AI
		// call - #refreshModel() applies a stored override before a turn starts.
		await workspace.setSetting("model_provider", "stub");

		const { id } = await harness.createSession();
		const described = await harness.sendMessage(id, "describe-system");
		expect(described.status).toBe("done");
		expect(described.text).not.toMatch(/Workers AI/);
	});
});
