// IRIS-224: pure helpers exposed to Iris Lite through the package `exports` map.
// Importing by package name goes through the map itself, so a missing file or a
// wrong path in package.json fails here. (That every exposed file also loads in
// workerd is checked by the workerd import test, IRIS-225.)

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8"));
const subpaths = Object.keys(pkg.exports).filter((k) => k !== "." && k !== "./package.json");

test("exports map: every subpath loads through the package name", async () => {
	assert.ok(subpaths.length >= 10, "expected the Lite subpaths to be listed");
	for (const sub of subpaths) {
		const mod = await import(`@irisworks/iris-runtime/${sub.slice(2)}`);
		assert.ok(Object.keys(mod).length > 0, `${sub} exports something`);
	}
});

test("exports map: the package.json subpath stays reachable", () => {
	assert.equal(pkg.exports["./package.json"], "./package.json");
});

test("exports map: the root entry for library hosts is kept", () => {
	assert.deepEqual(pkg.exports["."], { types: "./dist/index.d.ts", default: "./dist/index.js" });
});

// ── event-format ────────────────────────────────────────────────────────────

const { parseEvent, formatEventMessage } = await import("@irisworks/iris-runtime/event-format");

test("parseEvent: the three event types round-trip into the [EVENT:…] message", () => {
	const immediate = parseEvent(JSON.stringify({ type: "immediate", channelId: "C1", text: "hi" }), "a.json");
	assert.equal(formatEventMessage("a.json", immediate), "[EVENT:a.json:immediate:immediate] hi");
	const oneShot = parseEvent(
		JSON.stringify({ type: "one-shot", channelId: "C1", text: "later", at: "2026-12-12T10:00:00+05:30", runAsTask: true }),
		"b.json",
	);
	assert.equal(oneShot.runAsTask, true);
	assert.equal(formatEventMessage("b.json", oneShot), "[EVENT:b.json:one-shot:2026-12-12T10:00:00+05:30] later");
	const periodic = parseEvent(
		JSON.stringify({ type: "periodic", channelId: "C1", text: "tick", schedule: "0 9 * * *", timezone: "Asia/Kolkata" }),
		"c.json",
	);
	assert.equal(periodic.runAsTask, false);
	assert.equal(formatEventMessage("c.json", periodic), "[EVENT:c.json:periodic:0 9 * * *] tick");
});

test("parseEvent: bad input throws a message naming the file", () => {
	assert.throws(() => parseEvent("{}", "x.json"), /Missing required fields.*x\.json/);
	assert.throws(() => parseEvent(JSON.stringify({ type: "one-shot", channelId: "C", text: "t" }), "x.json"), /'at'/);
	assert.throws(() => parseEvent(JSON.stringify({ type: "periodic", channelId: "C", text: "t", schedule: "* * * * *" }), "x.json"), /'timezone'/);
	assert.throws(() => parseEvent(JSON.stringify({ type: "nope", channelId: "C", text: "t" }), "x.json"), /Unknown event type 'nope'/);
	assert.throws(() => parseEvent("not json", "x.json"));
});

// ── session-model ───────────────────────────────────────────────────────────

const { mergeSessionPatch } = await import("@irisworks/iris-runtime/session-model");

test("mergeSessionPatch: merges metadata and integrations, never changes id or createdAt", () => {
	const existing = {
		sessionId: "s1",
		createdAt: "2026-01-01T00:00:00.000Z",
		integrations: { slack: { originChannel: "C1", originThreadTs: "1.1" }, email: { clientEmail: "a@b.c" } },
		metadata: { trip: "Rome", keep: 1 },
	};
	const merged = mergeSessionPatch(existing, {
		sessionId: "evil",
		createdAt: "1999",
		metadata: { trip: "Paris" },
		integrations: { slack: { workingChannel: "C2" }, email: {} },
	});
	assert.equal(merged.sessionId, "s1");
	assert.equal(merged.createdAt, "2026-01-01T00:00:00.000Z");
	assert.deepEqual(merged.metadata, { trip: "Paris", keep: 1 });
	assert.deepEqual(merged.integrations.slack, { originChannel: "C1", originThreadTs: "1.1", workingChannel: "C2" });
	assert.deepEqual(merged.integrations.email, { clientEmail: "a@b.c" });
	assert.deepEqual(mergeSessionPatch(existing, {}), existing, "an empty patch changes nothing");
});

// ── api-helpers ─────────────────────────────────────────────────────────────

const { resolveCaller, secretMatches, validateSessionAttachmentsWith } = await import("@irisworks/iris-runtime/api-helpers");

test("resolveCaller: token decides the caller, open when no token is configured", () => {
	const registry = { scout: { token: "scout-token" }, none: {} };
	assert.equal(resolveCaller(undefined, "", registry), "iris", "no IRIS_API_TOKEN: local dev default");
	assert.equal(resolveCaller("Bearer main", "main", registry), "iris");
	assert.equal(resolveCaller("bearer scout-token", "main", registry), "scout");
	assert.equal(resolveCaller("Bearer wrong", "main", registry), null);
	assert.equal(resolveCaller("Bearer ", "main", registry), null);
	assert.equal(resolveCaller("main", "main", registry), null, "scheme is required");
});

test("secretMatches: equal strings match, any difference or length change does not", () => {
	assert.equal(secretMatches("abc", "abc"), true);
	assert.equal(secretMatches("abc", "abd"), false);
	assert.equal(secretMatches("abc", "abcd"), false);
	assert.equal(secretMatches("", "x"), false);
	assert.equal(secretMatches("abc\0", "abc"), false, "zero padding cannot be used to match a shorter secret");
});

test("validateSessionAttachmentsWith: only existing files inside the session dir pass", () => {
	const ops = {
		sessionPath: "SESSION-s1",
		safeJoin: (rel) => (rel.includes("..") ? undefined : `/ws/SESSION-s1/${rel}`),
		exists: (full) => full.endsWith("/up/a.png"),
	};
	assert.deepEqual(validateSessionAttachmentsWith("s1", undefined, ops), { attachments: [] });
	assert.deepEqual(validateSessionAttachmentsWith("s1", [{ local: "SESSION-s1/up/a.png" }], ops), {
		attachments: [{ local: "SESSION-s1/up/a.png" }],
	});
	assert.match(validateSessionAttachmentsWith("s1", "x", ops).error, /must be an array/);
	assert.match(validateSessionAttachmentsWith("s1", [{}], ops).error, /string `local` path/);
	assert.match(validateSessionAttachmentsWith("s1", [{ local: "SESSION-other/up/a.png" }], ops).error, /not inside SESSION-s1/);
	assert.match(validateSessionAttachmentsWith("s1", [{ local: "SESSION-s1/../x" }], ops).error, /escapes the session directory/);
	assert.match(validateSessionAttachmentsWith("s1", [{ local: "SESSION-s1/up/gone.png" }], ops).error, /does not exist/);
});

// ── bash-classify (re-exported by bash-policy, so core behaviour is unchanged) ──

test("bash-classify: same decisions through the new subpath and the old file", async () => {
	const fresh = await import("@irisworks/iris-runtime/bash-classify");
	const old = await import("../dist/engine/tools/bash-policy.js");
	for (const cmd of ["cat .env", "rm -rf /", "git push --force origin main", "ls -la"]) {
		assert.deepEqual(fresh.classifyCommand(cmd), old.classifyCommand(cmd), cmd);
	}
	assert.equal(fresh.classifyCommand("cat .env").action, "deny");
	assert.equal(fresh.classifyCommand("ls -la").action, "allow");
	assert.equal(fresh.AFFIRMATION_RE, old.AFFIRMATION_RE);
});

// ── import graph ────────────────────────────────────────────────────────────
// Loading a file in workerd is not proof it is Worker-safe: `nodejs_compat`
// stubs `fs`, so e.g. engine/sessions.js loads there and then fails on first use
// (IRIS-224 spike). So walk each exposed file's compiled imports and allow only
// relative files plus the two Node built-ins that work under `nodejs_compat`.

import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED_BARE = new Set(["node:crypto", "node:buffer"]);
const IMPORT_RE = /(?:^|[\n;])\s*(?:import|export)\s[^"'`]*?from\s*["']([^"']+)["']|(?:^|[\n;])\s*import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

function importGraphViolations(entry) {
	const seen = new Set();
	const bad = [];
	const walk = (file, via) => {
		if (seen.has(file)) return;
		seen.add(file);
		const src = readFileSync(file, "utf-8");
		for (const m of src.matchAll(IMPORT_RE)) {
			const spec = m[1] ?? m[2] ?? m[3];
			if (spec.startsWith(".")) {
				const next = resolve(dirname(file), spec);
				if (!existsSync(next)) bad.push(`${via} -> ${spec} (missing file)`);
				else walk(next, `${via} -> ${spec}`);
			} else if (!ALLOWED_BARE.has(spec)) {
				bad.push(`${via} -> ${spec}`);
			}
		}
	};
	walk(entry, entry.replace(/^.*\/dist\//, "dist/"));
	return bad;
}

test("exposed files only import relative files, node:crypto and node:buffer (transitively)", () => {
	for (const [sub, target] of Object.entries(pkg.exports)) {
		if (sub === "." || sub === "./package.json") continue; // the root barrel pulls in the whole engine on purpose
		const file = fileURLToPath(new URL(`../${target.default}`, import.meta.url));
		assert.deepEqual(importGraphViolations(file), [], `${sub} reaches a module Workers cannot run`);
	}
});

test("import graph check: catches a Node-only import (engine/sessions.js uses fs)", () => {
	const file = fileURLToPath(new URL("../dist/engine/sessions.js", import.meta.url));
	const bad = importGraphViolations(file);
	assert.ok(bad.some((v) => v.endsWith("-> fs")), `expected an fs violation, got ${JSON.stringify(bad)}`);
});
