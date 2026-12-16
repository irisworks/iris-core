// Runs the shared control-plane contract (../../contract/contract.mjs) against core's real compiled API server.
// The transport and the stop command are stubs: the contract checks the route wiring, not an agent run.

import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runContract } from "../../contract/contract.mjs";

const TOKEN = "contract-token";
process.env.IRIS_API_TOKEN = TOKEN; // read by startApiServer when it starts
const { startApiServer } = await import("../dist/engine/api.js");

const workingDir = mkdtempSync(join(tmpdir(), "iris-contract-test-"));
writeFileSync(join(workingDir, "agents.json"), "{}");
const transport = {
	ownsChannel: () => true,
	stopCommandHint: "stop",
	injectSessionMessage: async () => "stub reply",
	postMessage: async () => "1",
	updateMessage: async () => {},
	createContext: () => ({}),
	resetSessionContext: () => {},
};
const server = startApiServer(19577, workingDir, new Map(), () => [transport], { stop: async () => {} });
after(() => server.close());
const base = "http://127.0.0.1:19577";

test("core matches the control-plane contract", async () => {
	assert.deepEqual(await runContract({ base, token: TOKEN, side: "core" }), []);
});

test("a changed route fails the contract", async () => {
	// The wrapped fetch moves /stop, as if a PR renamed the route on core.
	const moved = (url, init) => fetch(url.replace("/stop", "/halt"), init);
	const failures = await runContract({ base, token: TOKEN, side: "core", fetchImpl: moved });
	assert.deepEqual(failures, ["stop: status 404, want 200"]);
});
