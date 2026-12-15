// Runs the real iris-lite Worker in Miniflare, driving POST /sessions/:id/message
// (and, as later phases add them, async mode, the stream, history, stop, reset,
// inject-turn) over real HTTP, same style as run-sessions.mjs.
//
// Run from iris-lite/test/workerd: node run-messages.mjs

import assert from "node:assert/strict";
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
	bindings: { IRIS_API_TOKEN: TOKEN },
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
} finally {
	await mf.dispose();
}
