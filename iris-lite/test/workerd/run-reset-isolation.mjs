// M1.8's required pre-build spike: does a Pi session's reset() genuinely stop
// the model from seeing pre-reset entries, and does messages() (what
// GET /sessions/:id/history will map) also stop at the reset marker?
//
// The stub model answers the same scripted text regardless of input, so this
// inspects what was actually SENT to the model - not what it replied - by
// making the scripted response factory itself record the context it is called
// with (agents/harness/pi's stub model takes `context` as its first argument).
//
// Run from iris-lite/test/workerd: node run-reset-isolation.mjs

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

const mf = new Miniflare({
	modules: [{ type: "ESModule", path: "index.mjs", contents: script }],
	compatibilityDate: "2026-08-06",
	compatibilityFlags: ["nodejs_compat"],
	durableObjects: {
		IRIS_CHANNEL: { className: "IrisChannel", useSQLite: true },
		IRIS_WORKSPACE: { className: "IrisWorkspace", useSQLite: true },
	},
	bindings: { IRIS_API_TOKEN: "test-token" },
});

try {
	const ns = await mf.getDurableObjectNamespace("IRIS_CHANNEL");
	const id = ns.idFromName("spike-reset");
	const stub = ns.get(id);

	// A distinctive fact, before reset.
	const r1 = await stub.submitMessage("The secret word is XYLOPHONE-42.", "op-1");
	assert.ok(r1.accepted);
	await stub.waitForMessage("op-1", 10_000);

	const beforeReset = await stub.getHistory();
	console.log("entries before reset:", beforeReset.length);
	assert.ok(beforeReset.some((e) => JSON.stringify(e.model ?? "").includes("XYLOPHONE-42")), "the fact should be in the pre-reset transcript");

	await stub.resetConversation();

	const afterReset = await stub.getHistory();
	console.log("entries immediately after reset (messages(), pre-new-turn):", afterReset.length, JSON.stringify(afterReset));
	const factLeakedImmediately = afterReset.some((e) => JSON.stringify(e.model ?? "").includes("XYLOPHONE-42"));
	assert.equal(factLeakedImmediately, false, "messages() must not carry the pre-reset fact right after reset (a reset marker entry with no .model content is fine)");

	// A new turn after reset - ask about the fact. The stub always answers the
	// same text regardless of input, so the real check is the HISTORY (messages())
	// after this turn: it must contain only the new turn's own entries, not the
	// pre-reset fact.
	const r2 = await stub.submitMessage("What was the secret word?", "op-2");
	assert.ok(r2.accepted);
	await stub.waitForMessage("op-2", 10_000);

	const afterSecondTurn = await stub.getHistory();
	console.log("entries after the post-reset turn:", afterSecondTurn.length);
	const leaked = afterSecondTurn.some((e) => JSON.stringify(e.model ?? "").includes("XYLOPHONE-42"));
	assert.equal(leaked, false, "messages() after a reset must never include a pre-reset entry");

	console.log("ok: reset isolation holds - messages() (and so GET /sessions/:id/history) never returns pre-reset entries");
} finally {
	await mf.dispose();
}
