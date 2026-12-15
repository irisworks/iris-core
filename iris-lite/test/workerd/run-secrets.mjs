// Proves SecretStore genuinely round-trips a secret through a real IrisWorkspace
// Durable Object in actual workerd (Miniflare), not just the node:sqlite
// simulation the rest of SecretStore's own tests use.
//
// Run from iris-lite: cd test/workerd && npm ci && node run-secrets.mjs

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const here = fileURLToPath(new URL(".", import.meta.url));

// write: false - the bundle stays in memory; it has no remaining relative
// imports to resolve from disk (bundle: true inlines everything apart from
// the externals below), so there is no need for a real scriptPath/modulesRoot.
const built = await build({
	entryPoints: [join(here, "entry.ts")],
	outfile: join(here, "__workerd-entry.mjs"), // a name, not a real file - write is off
	write: false,
	bundle: true,
	format: "esm",
	platform: "neutral",
	target: "es2022",
	conditions: ["workerd", "worker", "import"],
	// Provided by the real runtime: workerd itself ("cloudflare:workers"), and
	// node:* built-ins under the nodejs_compat flag this test turns on below.
	external: ["cloudflare:workers", "node:*"],
});

const mf = new Miniflare({
	modules: true,
	scriptPath: join(here, "__workerd-entry.mjs"), // label only - this file is never written or read
	script: built.outputFiles[0].text,
	compatibilityDate: "2026-07-01",
	compatibilityFlags: ["nodejs_compat"],
	durableObjects: { WORKSPACE: { className: "IrisWorkspace", useSQLite: true } },
	bindings: { IRIS_ENCRYPTION_KEY: randomBytes(32).toString("base64") },
});
try {
	const res = await mf.dispatchFetch("http://localhost/");
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	assert.equal(body.value, "ghp_abc123", "the secret round-trips through the real Durable Object");
	assert.equal(body.list.length, 1);
	const [meta] = body.list;
	assert.equal(meta.name, "github-token");
	assert.equal(meta.proxyOnly, true);
	assert.equal(meta.decryptable, true);
	for (const key of ["value", "iv", "ciphertext"]) {
		assert.ok(!(key in meta), `list() must not include ${key}`);
	}
	console.log("ok: a secret round-trips through SecretStore in a real Durable Object, under workerd");
} finally {
	await mf.dispose();
}
