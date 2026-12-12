// IRIS-224: CodeQL flagged three regexes as polynomial-time (ReDoS) once they were
// reachable from the package `exports`. They were replaced by linear code. These
// tests pin the edge cases the old regexes defined (the replacement was fuzzed
// against them, 900k cases, 0 differences) and guard against a slow rewrite.

import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyCommand } from "@irisworks/iris-runtime/bash-classify";
import { toTelegramHtmlChunks } from "../dist/transports/telegram/telegram.js";

const confirms = (cmd) => classifyCommand(cmd).action === "confirm";

test("rm -rf at the filesystem root or a top-level dir asks for confirmation", () => {
	for (const cmd of [
		"rm -rf /",
		"rm -rf /*",
		"rm -fr / ",
		"sudo rm -r -f /",
		"rm --recursive /",
		"rm --force /",
		"rm -rf /usr",
		"rm -rf /usr/",
		"rm -rf /usr/*",
		"rm -rf /usr/   ",
		"rm -rf /home && echo done",
		"echo hi; rm -rf /",
		"rm\n-rf\n/", // a newline counts as the whitespace between tokens
		"rm -rf x /", // other arguments may sit before the target
	]) {
		assert.equal(confirms(cmd), true, cmd);
	}
});

test("near-misses stay allowed", () => {
	for (const cmd of [
		"rm -rf /;", // `/` must be followed by `*`, whitespace or the end
		"rm -rf /tmp/x",
		"rm -rf /lib64",
		"rm -rf /usr1",
		"rm -rf ./",
		"rm -rf",
		"rm / -rf", // the flag has to come before the target
		"rm -rf1 /", // flag must end at a word boundary
		"rm -x /",
		"rmx -rf /",
		"xrm -rf /",
		"rm -rf x; ls /", // a `;` ends the command
		"rm x\ny -rf /", // the flag is on another line than rm
		"ls -rf /",
	]) {
		assert.equal(confirms(cmd), false, cmd);
	}
});

test("rm check runs in linear time on adversarial input", () => {
	const N = 100_000;
	const started = Date.now();
	for (const cmd of [
		"rm" + " -f".repeat(N),
		"rm -" + "f".repeat(N) + "1",
		"rm ".repeat(N),
		"rm -rf" + " x".repeat(N),
	]) {
		classifyCommand(cmd);
	}
	assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test("code fences: closed, unclosed, with a language, back to back", () => {
	const html = (t, max = 4096) => toTelegramHtmlChunks(t, max);
	assert.deepEqual(html("```js\nlet a = 1;\n```"), ["<pre><code>let a = 1;</code></pre>"]);
	assert.deepEqual(html("```"), ["```"], "a lone fence is plain text");
	assert.deepEqual(html("```code"), ["```code"], "an unclosed fence is plain text");
	assert.deepEqual(html("a\n```\nx```\nb"), ["a\n<pre><code>x</code></pre>\nb"]);
	assert.deepEqual(html("a\n```x```\nb"), ["a\n<pre><code></code></pre>\nb"], "a word after the opening fence is the language");
	assert.equal(html("```a```\n```b```").length, 1);
});

test("a fenced block longer than the limit is split into re-fenced pieces", () => {
	const body = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
	const chunks = toTelegramHtmlChunks("```py\n" + body + "\n```", 120);
	assert.ok(chunks.length > 1);
	for (const c of chunks) {
		assert.ok(c.length <= 120, `chunk too long: ${c.length}`);
		assert.match(c, /^<pre><code>[\s\S]*<\/code><\/pre>$/);
	}
	assert.equal(chunks.map((c) => c.replace(/<\/?(pre|code)>/g, "")).join("\n"), body);
});
