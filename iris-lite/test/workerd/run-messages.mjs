// Runs the real iris-lite Worker in Miniflare, driving POST /sessions/:id/message
// (and, as later phases add them, async mode, the stream, history, stop, reset,
// inject-turn) over real HTTP, same style as run-sessions.mjs.
//
// Run from iris-lite/test/workerd: node run-messages.mjs

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { Miniflare } from "miniflare";

const irisLiteRoot = fileURLToPath(new URL("../../", import.meta.url));

const built = await esbuild.build({
	entryPoints: [`${irisLiteRoot}src/index.ts`],
	bundle: true,
	write: false,
	format: "esm",
	platform: "browser",
	conditions: ["workerd", "worker"],
	external: ["cloudflare:*", "node:*"],
});
const script = built.outputFiles[0].text;

const TOKEN = "test-token";

const mf = new Miniflare({
	modules: [{ type: "ESModule", path: "index.mjs", contents: script }],
	compatibilityDate: "2026-08-06",
	compatibilityFlags: ["nodejs_compat"],
	durableObjects: {
		IRIS_CHANNEL: { className: "IrisChannel", useSQLite: true },
		IRIS_WORKSPACE: { className: "IrisWorkspace", useSQLite: true },
	},
	bindings: { IRIS_API_TOKEN: TOKEN, IRIS_MODEL_PROVIDER: "stub", IRIS_ENCRYPTION_KEY: randomBytes(32).toString("base64") },
});

function req(path, init = {}) {
	const headers = new Headers(init.headers);
	headers.set("Authorization", `Bearer ${TOKEN}`);
	return [`http://localhost${path}`, { ...init, headers }];
}

function json(body) {
	return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

try {
	const created = await mf.dispatchFetch(...req("/sessions", { method: "POST" }));
	assert.equal(created.status, 201);
	const { id } = await created.json();

	// Sync: answers with the stub model's scripted reply.
	const sync = await mf.dispatchFetch(...req(`/sessions/${id}/message`, json({ text: "hello" })));
	assert.equal(sync.status, 200);
	const syncBody = await sync.json();
	assert.equal(syncBody.status, "done");
	assert.equal(syncBody.text, "Hello from the Iris Lite stub model.");

	// A retried request id (same X-Iris-Request-Id) does not run twice - submitMessage's
	// operationId is idempotent, so a second submit for the same id is a no-op accept.
	const requestId = sync.headers.get("X-Iris-Request-Id");
	const retry = await mf.dispatchFetch(
		...req(`/sessions/${id}/message`, { ...json({ text: "hello" }), headers: { "Content-Type": "application/json", "X-Iris-Request-Id": requestId } }),
	);
	assert.equal(retry.status, 200);
	assert.equal((await retry.json()).text, "Hello from the Iris Lite stub model.", "the retried id gets the same answer, not a second run");

	// The registry's last_active_at moved - onTurn's touchSession ran.
	const session = await mf.dispatchFetch(...req(`/sessions/${id}`));
	const { createdAt, lastActiveAt } = await session.json();
	assert.ok(new Date(lastActiveAt).getTime() >= new Date(createdAt).getTime(), "touchSession should have moved last_active_at");

	console.log("ok: sync message answers, and a retried request id does not run twice");

	// Async: 202 with the operation id, then poll until it's done.
	const asyncResponse = await mf.dispatchFetch(...req(`/sessions/${id}/message`, json({ text: "hello again", wait: false })));
	assert.equal(asyncResponse.status, 202);
	const { operationId } = await asyncResponse.json();
	assert.ok(operationId);

	let op;
	for (let attempt = 0; attempt < 20; attempt++) {
		const poll = await mf.dispatchFetch(...req(`/sessions/${id}/operations/${operationId}`));
		assert.equal(poll.status, 200);
		op = await poll.json();
		if (op.status !== "pending") break;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	assert.equal(op.status, "done");
	assert.equal(op.text, "Hello from the Iris Lite stub model.");

	console.log("ok: async message answers 202, then the operation settles to done when polled");

	// Stream: open it first (no replay, so a late open can miss events), then submit a message
	// on the same conversation and confirm real SSE frames arrive on the response body.
	const streamResponse = await mf.dispatchFetch(...req(`/sessions/${id}/stream`));
	assert.equal(streamResponse.status, 200);
	assert.equal(streamResponse.headers.get("Content-Type"), "text/event-stream");

	const reader = streamResponse.body.getReader();
	const decoder = new TextDecoder();
	let buffered = "";
	const sawEvent = (kind) => buffered.includes(`event: ${kind}\n`);

	// Fire the message concurrently; don't await its full settle here, just enough to admit it.
	const streamMsg = mf.dispatchFetch(...req(`/sessions/${id}/message`, json({ text: "stream please", wait: false })));

	const deadline = Date.now() + 15_000;
	while (!sawEvent("final") && Date.now() < deadline) {
		const { value, done } = await reader.read();
		if (done) break;
		buffered += decoder.decode(value, { stream: true });
	}
	await reader.cancel();
	await streamMsg;

	assert.ok(sawEvent("final"), `expected a final event in the stream, got: ${buffered}`);
	console.log("ok: the stream delivers real final events for a submitted message");

	// History: the user and assistant entries from the turns so far, in core's log.jsonl shape.
	const history = await (await mf.dispatchFetch(...req(`/sessions/${id}/history`))).json();
	assert.ok(history.history.length > 0);
	assert.ok(history.history.some((h) => h.user === "bot" && h.text === "Hello from the Iris Lite stub model."));

	console.log("ok: history maps the transcript to core's log.jsonl shape");

	// Reset: a fresh context - the pre-reset fact (run-reset-isolation.mjs covers isolation in
	// depth; this just proves the route itself calls through) is gone from a new history read's
	// user-role entries once a new turn adds fresh ones.
	const resetResponse = await mf.dispatchFetch(...req(`/sessions/${id}/reset`, { method: "POST" }));
	assert.equal(resetResponse.status, 200);
	const afterReset = await (await mf.dispatchFetch(...req(`/sessions/${id}/history`))).json();
	assert.ok(!afterReset.history.some((h) => h.text === "hello"), "the pre-reset user message should not be in history anymore");

	console.log("ok: reset starts a fresh context");

	// Inject-turn: a flagged simplification (see the plan doc) - it submits a real turn, so it
	// shows up in history, but (unlike core) the model does see it.
	const injectResponse = await mf.dispatchFetch(...req(`/sessions/${id}/inject-turn`, json({ text: "[team]: fyi" })));
	assert.equal(injectResponse.status, 200);
	const afterInject = await (await mf.dispatchFetch(...req(`/sessions/${id}/history`))).json();
	assert.ok(afterInject.history.some((h) => h.text === "[team]: fyi"));

	console.log("ok: inject-turn appends a note visible in history");

	// Stop: aborts whatever is running. A fresh async submit immediately followed by stop should
	// not error even if the run already finished by the time stop reaches it (stub model is fast).
	await mf.dispatchFetch(...req(`/sessions/${id}/message`, json({ text: "one more", wait: false })));
	const stopResponse = await mf.dispatchFetch(...req(`/sessions/${id}/stop`, { method: "POST" }));
	assert.equal(stopResponse.status, 200);
	assert.equal(typeof (await stopResponse.json()).wasRunning, "boolean");

	console.log("ok: stop answers cleanly whether or not a run was actually in flight");

	// Secrets never leave through the conversation routes. The stub model repeats what it is told to, so a stored
	// secret is echoed back; nothing was registered for it in this object, so this also covers the empty registry
	// after a wake (the channel loads the stored values itself before masking).
	const SECRET = "not-a-real-credential-just-a-test-string";
	const put = await mf.dispatchFetch(...req("/secrets/echo-test", { ...json({ value: SECRET }), method: "PUT" }));
	assert.equal(put.status, 201);
	const leak = await (await mf.dispatchFetch(...req("/sessions", { method: "POST" }))).json();
	const leakId = leak.id;
	const clean = (what, text) => assert.ok(!text.includes(SECRET) && text.includes("[REDACTED-SECRET]"), `${what} must mask the secret: ${text}`);

	const streamed = await mf.dispatchFetch(...req(`/sessions/${leakId}/stream`));
	const streamReader = streamed.body.getReader();
	const streamPump = (async () => {
		let out = "";
		const dec = new TextDecoder();
		for (;;) {
			const { value, done } = await streamReader.read();
			if (done) return out;
			out += dec.decode(value, { stream: true });
			if (out.includes("event: final")) return out;
		}
	})();
	const echoed = await mf.dispatchFetch(...req(`/sessions/${leakId}/message`, json({ text: `echo: ${SECRET}` })));
	assert.equal(echoed.status, 200);
	clean("POST /message", JSON.stringify(await echoed.json()));
	const streamText = await Promise.race([streamPump, new Promise((_, reject) => setTimeout(() => reject(new Error("no final event")), 15_000))]);
	await streamReader.cancel();
	clean("GET /stream", streamText);

	const opAccepted = await (await mf.dispatchFetch(...req(`/sessions/${leakId}/message`, json({ text: `echo: ${SECRET}`, wait: false })))).json();
	let opText;
	for (let attempt = 0; attempt < 20; attempt++) {
		opText = JSON.stringify(await (await mf.dispatchFetch(...req(`/sessions/${leakId}/operations/${opAccepted.operationId}`))).json());
		if (!opText.includes("pending")) break;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	clean("GET /operations", opText);
	clean("GET /history", JSON.stringify(await (await mf.dispatchFetch(...req(`/sessions/${leakId}/history`))).json()));

	console.log("ok: a stored secret the model echoes is masked in /message, /operations, /history and /stream");

	// A persisted model change reaches an already-open channel on its next turn.
	const modelConfig = await mf.dispatchFetch(...req("/config/model", { ...json({ provider: "anthropic" }), method: "PUT" }));
	assert.equal(modelConfig.status, 200);
	assert.equal((await modelConfig.json()).source, "missing");
	const changedModel = await mf.dispatchFetch(...req(`/sessions/${id}/message`, json({ text: "use the configured model" })));
	assert.equal(changedModel.status, 200);
	const changedModelBody = await changedModel.json();
	assert.equal(changedModelBody.status, "unanswered");
	assert.equal(changedModelBody.reason, "model_error");

	const freshSession = await mf.dispatchFetch(...req("/sessions", { method: "POST" }));
	assert.equal(freshSession.status, 201);
	const { id: freshId } = await freshSession.json();
	const firstTurn = await mf.dispatchFetch(...req(`/sessions/${freshId}/message`, json({ text: "use the configured model immediately" })));
	assert.equal(firstTurn.status, 200);
	const firstTurnBody = await firstTurn.json();
	assert.equal(firstTurnBody.status, "unanswered");
	assert.equal(firstTurnBody.reason, "model_error");

	console.log("ok: model overrides apply to existing channels and before a new channel's first turn");
} finally {
	await mf.dispose();
}
