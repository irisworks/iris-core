// Runs the real iris-lite Worker in Miniflare (real SQLite-backed Durable
// Objects, real cross-object RPC) - the one thing the plain-Node fakes in
// ../session-delete.test.ts can't prove: that a real IrisWorkspace ->
// IrisChannel RPC call across two real Durable Objects, calling the real
// ctx.storage.deleteAll(), actually completes without error.
//
// Run from iris-lite after `npm ci` in this directory: cd test/workerd && npm ci && npm test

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
	compatibilityDate: "2026-08-06", // newest date this Miniflare's bundled workerd binary supports
	compatibilityFlags: ["nodejs_compat"],
	durableObjects: {
		IRIS_CHANNEL: { className: "IrisChannel", useSQLite: true },
		IRIS_WORKSPACE: { className: "IrisWorkspace", useSQLite: true },
	},
	bindings: { IRIS_API_TOKEN: TOKEN, IRIS_MODEL_PROVIDER: "stub" },
});

function req(path, init = {}) {
	const headers = new Headers(init.headers);
	headers.set("Authorization", `Bearer ${TOKEN}`);
	return [`http://localhost${path}`, { ...init, headers }];
}

try {
	// The migration applies and the Worker actually boots.
	const health = await mf.dispatchFetch(...req("/health"));
	assert.equal(health.status, 200);
	assert.deepEqual(await health.json(), { ok: true, configured: true });

	// Create a session (a real IrisWorkspace row) and put a real file in its
	// IrisChannel's own SQLite storage.
	const created = await mf.dispatchFetch(...req("/sessions", { method: "POST" }));
	assert.equal(created.status, 201);
	const { id } = await created.json();

	const firstUpload = await mf.dispatchFetch(
		...req(`/sessions/${id}/attachments`, { method: "POST", body: "hello", headers: { "X-Filename": "marker.txt" } }),
	);
	assert.equal(firstUpload.status, 201);
	const { path: firstPath } = await firstUpload.json();
	assert.equal(firstPath, "/workspace/attachments/marker.txt", "first upload gets the plain name, nothing to collide with yet");

	// Delete: a real cross-object RPC call (IrisWorkspace -> IrisChannel.deleteConversation()) that
	// genuinely runs ctx.storage.deleteAll() on the conversation's own object. Succeeding (not 500)
	// is itself the proof the fakes in session-delete.test.ts couldn't give: the real RPC boundary
	// and the real deleteAll() call both complete cleanly, not just the mocked-out sequence.
	const deleted = await mf.dispatchFetch(...req(`/sessions/${id}`, { method: "DELETE" }));
	assert.equal(deleted.status, 200);

	const afterDelete = await mf.dispatchFetch(...req(`/sessions/${id}`));
	assert.equal(afterDelete.status, 404, "the registry row is gone");

	console.log("ok: sessions create/attach/delete round-trips through real Durable Objects");
} finally {
	await mf.dispose();
}
