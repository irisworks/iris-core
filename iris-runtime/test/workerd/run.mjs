// Loads every file exposed by the `exports` map in workerd (Miniflare) with
// `nodejs_compat`, then calls one function from each in the Worker. Loading alone
// is not proof: `nodejs_compat` stubs `fs`, so a Node-only file can load and only
// fail when used. The import-graph test in ../runtime-exports.test.mjs covers that
// side; this one proves the exposed code actually runs in workerd.
//
// Run from iris-runtime after `npm run build`:  cd test/workerd && npm install --no-package-lock && npm test

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const runtime = fileURLToPath(new URL("../../", import.meta.url));
const dist = join(runtime, "dist");
const pkg = JSON.parse(readFileSync(join(runtime, "package.json"), "utf-8"));
const subpaths = Object.entries(pkg.exports).filter(([k]) => k !== "." && k !== "./package.json");
const specifier = (target) => {
	assert.equal(typeof target?.default, "string", "every subpath in `exports` must be { types, default }");
	return "./" + relative(dist, join(runtime, target.default));
};

const imports = subpaths.map(([k, t], i) => `import * as m${i} from "${specifier(t)}"; // ${k}`).join("\n");
const loaded = subpaths.map(([k], i) => `\t"${k}": Object.keys(m${i}).length,`).join("\n");
const entry = `${imports}
export default {
	fetch() {
		const byName = Object.fromEntries([${subpaths.map(([k], i) => `["${k}", m${i}]`).join(", ")}]);
		const out = { loaded: {
${loaded}
		}, ran: {} };
		const claim = new byName["./telegram-claim-core"].TelegramClaimCore({ read: () => null, write: () => {} });
		out.ran.claimToken = claim.generateToken();            // global crypto.getRandomValues
		out.ran.secretMatch = [byName["./api-helpers"].secretMatches("a", "a"), byName["./api-helpers"].secretMatches("a", "b")]; // node:crypto + node:buffer
		out.ran.classify = byName["./bash-classify"].classifyCommand("rm -rf /").action;
		out.ran.html = byName["./telegram-format"].toTelegramHtml("**b** <x>");
		out.ran.event = byName["./event-format"].formatEventMessage("e.json", byName["./event-format"].parseEvent('{"type":"immediate","channelId":"C","text":"hi"}', "e.json"));
		out.ran.merge = byName["./session-model"].mergeSessionPatch({ sessionId: "s", createdAt: "t", integrations: { slack: { originChannel: "C", originThreadTs: "1" }, email: {} }, metadata: { a: 1 } }, { metadata: { b: 2 } }).metadata;
		out.ran.strip = byName["./context-helpers"].stripDynamicContext("<dynamic_context>x</dynamic_context>\\n\\nhello");
		out.ran.redact = typeof byName["./redact"].redactKnownSecrets("plain");
		return Response.json(out);
	},
};`;

const mf = new Miniflare({
	modules: true,
	script: entry,
	scriptPath: join(dist, "__workerd-entry.mjs"),
	modulesRoot: dist,
	modulesRules: [{ type: "ESModule", include: ["**/*.js"] }], // the built files are ES modules
	compatibilityDate: "2026-07-01",
	compatibilityFlags: ["nodejs_compat"],
});
try {
	const res = await mf.dispatchFetch("http://localhost/");
	const body = await res.json();
	assert.equal(res.status, 200, JSON.stringify(body));
	for (const [k] of subpaths) assert.ok(body.loaded[k] > 0, `${k} exports something in workerd`);
	assert.match(body.ran.claimToken, /^[0-9a-f]{64}$/);
	assert.deepEqual(body.ran.secretMatch, [true, false]);
	assert.equal(body.ran.classify, "confirm");
	assert.equal(body.ran.html, "<b>b</b> &lt;x&gt;");
	assert.equal(body.ran.event, "[EVENT:e.json:immediate:immediate] hi");
	assert.deepEqual(body.ran.merge, { a: 1, b: 2 });
	assert.equal(body.ran.strip, "hello");
	assert.equal(body.ran.redact, "string");
	console.log(`ok: ${subpaths.length} subpaths loaded and exercised in workerd`);
} finally {
	await mf.dispose();
}
