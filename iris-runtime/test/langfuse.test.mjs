// Langfuse session correlation (#133) — traces must carry the Iris session id
// so Pupil (IRIS-97) can read them back via /api/public/sessions/:sessionId.
// Drives the real compiled client against a stub OTel ingestion server.
// Transport: OTLP/HTTP JSON → POST /api/public/otel/v1/traces (IRIS-171).

import assert from "node:assert/strict";
import { test, after } from "node:test";
import { createServer } from "node:http";
import {
	LangfuseClient,
	langfuseConfigFromEnv,
	langfuseSessionId,
	getLangfuseClient,
	setLangfuseClient,
	loadLangfuseHook,
	setLangfuseHook,
	toChatMessage,
	chatWindow,
	MAX_REPLY_CHARS,
} from "../dist/engine/langfuse.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const servers = [];

after(() => {
	for (const server of servers) server.close();
	setLangfuseClient(undefined);
});

// -- OTLP helpers ------------------------------------------------------------

/** Extract all spans from the first resourceSpans entry. */
function getSpans(payload) {
	return payload?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? [];
}

/** Get the string/int/double/array value of a named attribute on a span. */
function getAttr(span, key) {
	const a = span.attributes?.find((a) => a.key === key);
	if (!a) return undefined;
	const v = a.value;
	if ("stringValue" in v) return v.stringValue;
	if ("intValue" in v) return parseInt(v.intValue, 10);
	if ("doubleValue" in v) return v.doubleValue;
	if ("arrayValue" in v) return v.arrayValue.values.map((v) => v.stringValue ?? v.intValue);
	return undefined;
}

/** JSON.parse a string attribute (input/output/usage_details are JSON strings). */
function jsonAttr(span, key) {
	const s = getAttr(span, key);
	return s !== undefined ? JSON.parse(s) : undefined;
}

function rootSpan(spans) {
	return spans.find((s) => !s.parentSpanId);
}

function childSpanNamed(spans, name) {
	return spans.find((s) => s.parentSpanId && s.name === name);
}

function childSpanOfType(spans, type) {
	return spans.find((s) => s.parentSpanId && getAttr(s, "langfuse.observation.type") === type);
}

// -- Stub server -------------------------------------------------------------

/** Stub OTel ingestion endpoint; records every OTLP payload it receives. */
async function stubLangfuse({ status = 200 } = {}) {
	const payloads = [];
	const headers = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			headers.push({ url: req.url, authorization: req.headers.authorization });
			try {
				payloads.push(JSON.parse(body));
			} catch {
				payloads.push(null);
			}
			res.writeHead(status, { "content-type": "application/json" });
			res.end("{}");
		});
	});
	servers.push(server);
	const baseUrl = await new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
	});
	return { baseUrl, payloads, headers };
}

function client(baseUrl, overrides = {}) {
	return new LangfuseClient({
		baseUrl,
		publicKey: "pk-test",
		secretKey: "sk-test",
		environment: "test",
		release: "1.2.3",
		timeoutMs: 2000,
		captureIo: true,
		...overrides,
	});
}

const usage = {
	input: 100,
	output: 20,
	cacheRead: 40,
	cacheWrite: 10,
	cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.0002, total: 0.0033 },
};

// -- Tests -------------------------------------------------------------------

test("session id strips the SESSION- channel prefix", () => {
	assert.equal(langfuseSessionId("SESSION-abc-123"), "abc-123");
	assert.equal(langfuseSessionId("C0123SLACK"), "C0123SLACK");
});

test("config is undefined without keys and disabled explicitly", () => {
	assert.equal(langfuseConfigFromEnv({}), undefined);
	assert.equal(langfuseConfigFromEnv({ LANGFUSE_PUBLIC_KEY: "pk" }), undefined);
	assert.equal(
		langfuseConfigFromEnv({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk", LANGFUSE_ENABLED: "false" }),
		undefined,
	);
});

test("config reads LANGFUSE_HOST, falls back to LANGFUSE_BASE_URL, trims trailing slash", () => {
	assert.equal(
		langfuseConfigFromEnv({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk", LANGFUSE_HOST: "http://lf.local/" })
			.baseUrl,
		"http://lf.local",
	);
	assert.equal(
		langfuseConfigFromEnv({
			LANGFUSE_PUBLIC_KEY: "pk",
			LANGFUSE_SECRET_KEY: "sk",
			LANGFUSE_BASE_URL: "http://alias.local",
		}).baseUrl,
		"http://alias.local",
	);
	// Default host when only keys are set.
	assert.equal(
		langfuseConfigFromEnv({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" }).baseUrl,
		"https://cloud.langfuse.com",
	);
});

test("a generation with a parentSpanKey nests under the tool span recorded with that spanKey, and without keys nothing changes (#316)", async () => {
	const stub = await stubLangfuse();
	const trace = client(stub.baseUrl).startTrace({ sessionId: "session-2", channelId: "SESSION-session-2" });
	const t = new Date("2026-07-30T10:00:00.000Z");
	// the child is recorded BEFORE its parent tool span (a task reports its calls when it ends, then the tool call ends)
	trace.recordGeneration({ name: "task-llm-call", startTime: t, endTime: t, output: "x", usage, parentSpanKey: "call-1" });
	trace.recordTool({ name: "task", spanKey: "call-1", startTime: t, endTime: t });
	trace.recordGeneration({ name: "llm-call", startTime: t, endTime: t, output: "y", usage });
	trace.recordTool({ name: "bash", startTime: t, endTime: t });
	// a tool the task ran inside its isolated run nests the same way
	trace.recordTool({ name: "read", startTime: t, endTime: t, parentSpanKey: "call-1" });
	trace.end({ output: "done" });
	await trace.flush();

	const spans = getSpans(stub.payloads[0]);
	const root = rootSpan(spans);
	const taskSpan = childSpanNamed(spans, "task");
	const inner = childSpanNamed(spans, "task-llm-call");
	assert.equal(inner.parentSpanId, taskSpan.spanId, "the task's call is nested under the task span");
	assert.equal(taskSpan.parentSpanId, root.spanId);
	assert.equal(childSpanNamed(spans, "llm-call").parentSpanId, root.spanId, "a call without a key stays under the root");
	assert.equal(childSpanNamed(spans, "bash").parentSpanId, root.spanId);
	assert.equal(childSpanNamed(spans, "read").parentSpanId, taskSpan.spanId, "an inner tool call nests under the task span");
	assert.equal(new Set(spans.map((x) => x.spanId)).size, spans.length, "every span id is unique");
});

test("a child whose parent span was never recorded hangs under the root, not dangling (#316)", async () => {
	const stub = await stubLangfuse();
	const trace = client(stub.baseUrl).startTrace({ sessionId: "session-3", channelId: "SESSION-session-3" });
	const t = new Date("2026-07-30T10:00:00.000Z");
	// the run was aborted before the task's own tool span could be recorded
	trace.recordGeneration({ name: "task-llm-call", startTime: t, endTime: t, output: "x", usage, parentSpanKey: "never-recorded" });
	trace.recordTool({ name: "bash", startTime: t, endTime: t, parentSpanKey: "never-recorded" });
	trace.end({ output: "done" });
	await trace.flush();
	const spans = getSpans(stub.payloads[0]);
	const root = rootSpan(spans);
	assert.equal(childSpanNamed(spans, "task-llm-call").parentSpanId, root.spanId);
	assert.equal(childSpanNamed(spans, "bash").parentSpanId, root.spanId);
});

test("a flushed run trace carries sessionId, usage/cost, and tool observations via OTel", async () => {
	const stub = await stubLangfuse();
	const trace = client(stub.baseUrl).startTrace({
		sessionId: "session-1",
		channelId: "SESSION-session-1",
		userId: "api",
		input: "book me a flight",
		model: "claude-opus-4-6",
		provider: "anthropic",
		transportId: "slack",
	});
	const start = new Date("2026-07-30T10:00:00.000Z");
	const end = new Date("2026-07-30T10:00:02.000Z");
	trace.recordTool({ name: "bash", startTime: start, endTime: end, input: { cmd: "ls" }, output: "ok" });
	trace.recordGeneration({ startTime: start, endTime: end, output: "done", usage });
	trace.end({ output: "done", stopReason: "stop", usage });
	await trace.flush();

	assert.equal(stub.payloads.length, 1);
	assert.equal(stub.headers[0].url, "/api/public/otel/v1/traces");
	assert.equal(stub.headers[0].authorization, `Basic ${Buffer.from("pk-test:sk-test").toString("base64")}`);

	const spans = getSpans(stub.payloads[0]);
	const root = rootSpan(spans);
	assert.ok(root, "root span must exist");
	assert.equal(root.traceId, trace.traceId.replace(/-/g, ""));
	assert.equal(getAttr(root, "langfuse.session.id"), "session-1");
	assert.equal(getAttr(root, "langfuse.user.id"), "api");
	assert.equal(getAttr(root, "langfuse.environment"), "test");
	assert.equal(getAttr(root, "langfuse.release"), "1.2.3");
	assert.deepEqual(getAttr(root, "langfuse.trace.tags"), ["iris", "transport:slack"]);
	assert.equal(getAttr(root, "langfuse.trace.metadata.channelId"), "SESSION-session-1");
	assert.equal(getAttr(root, "langfuse.trace.metadata.sessionId"), "session-1");
	assert.equal(getAttr(root, "langfuse.trace.metadata.totalCostUsd"), "0.0033");
	assert.equal(jsonAttr(root, "langfuse.trace.output"), "done");
	assert.equal(jsonAttr(root, "langfuse.trace.input"), "book me a flight");
	// Langfuse v4 reads input/output per observation, not from the trace fields (#312).
	assert.equal(jsonAttr(root, "langfuse.observation.input"), "book me a flight");
	assert.equal(jsonAttr(root, "langfuse.observation.output"), "done");

	const gen = childSpanOfType(spans, "generation");
	assert.ok(gen, "generation child span must exist");
	assert.equal(gen.parentSpanId, root.spanId);
	assert.equal(getAttr(gen, "langfuse.observation.model.name"), "claude-opus-4-6");
	const usageDetails = jsonAttr(gen, "langfuse.observation.usage_details");
	assert.equal(usageDetails.input, 100);
	assert.equal(usageDetails.output, 20);
	assert.equal(usageDetails.total, 170);
	const costDetails = jsonAttr(gen, "langfuse.observation.cost_details");
	assert.equal(costDetails.total, 0.0033);

	const tool = childSpanNamed(spans, "bash");
	assert.ok(tool, "tool child span must exist");
	assert.equal(tool.parentSpanId, root.spanId);
	assert.equal(getAttr(tool, "langfuse.observation.type"), "tool");
	assert.equal(getAttr(tool, "langfuse.observation.level"), "DEFAULT");
	assert.equal(tool.startTimeUnixNano, String(BigInt(start.getTime()) * 1_000_000n));

	// Langfuse v4 reads session, user, environment, release, name and tags per
	// observation: every child must carry them, or session totals miss its cost (#312).
	for (const child of [gen, tool]) {
		assert.equal(getAttr(child, "langfuse.session.id"), "session-1");
		assert.equal(getAttr(child, "langfuse.user.id"), "api");
		assert.equal(getAttr(child, "langfuse.environment"), "test");
		assert.equal(getAttr(child, "langfuse.release"), "1.2.3");
		assert.equal(getAttr(child, "langfuse.trace.name"), "iris-run");
		assert.deepEqual(getAttr(child, "langfuse.trace.tags"), ["iris", "transport:slack"]);
	}
});

// -- Chat messages on generations ----------------------------------------------

test("toChatMessage maps user, assistant (with tool calls, no thinking) and tool results", () => {
	assert.deepEqual(toChatMessage({ role: "user", content: "plan Bali" }), { role: "user", content: "plan Bali" });
	assert.deepEqual(
		toChatMessage({ role: "user", content: [{ type: "text", text: "see this" }, { type: "image", data: "AAAA" }] }),
		{ role: "user", content: "see this\n[image]" },
	);
	assert.deepEqual(
		toChatMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "secret reasoning" },
				{ type: "text", text: "Searching." },
				{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
			],
		}),
		{
			role: "assistant",
			content: "Searching.",
			tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }],
		},
	);
	assert.deepEqual(toChatMessage({ role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "ok" }] }), {
		role: "tool",
		tool_call_id: "c1",
		content: "ok",
	});
	assert.equal(toChatMessage({ role: "custom", content: "x" }), undefined);
	assert.equal(toChatMessage(null), undefined);
});

test("chat messages are capped per message and windowed, so the list stays valid", () => {
	const big = toChatMessage({ role: "toolResult", toolCallId: "c", content: [{ type: "text", text: "x".repeat(50_000) }] });
	assert.ok(big.content.length < 2100 && big.content.endsWith("(truncated)"));
	const many = Array.from({ length: 100 }, (_, i) => ({ role: "user", content: String(i) }));
	const window = chatWindow(many);
	assert.equal(window.length, 40);
	assert.equal(window[0].content, "0"); // what started the turn
	assert.equal(window.at(-1).content, "99");
});

test("a user message loses its <dynamic_context> block (memory never leaves the host)", () => {
	const prompt = "<dynamic_context>\n## Current Memory\nsecret memory note\n</dynamic_context>\n\n[2026-11-30 10:00] alice: plan Bali";
	const chat = toChatMessage({ role: "user", content: [{ type: "text", text: prompt }] });
	assert.equal(chat.content, "[2026-11-30 10:00] alice: plan Bali");
	assert.ok(!chat.content.includes("secret memory"));
});

test("the chat list fits the field cap, and many tool calls share one message budget", () => {
	const big = (i) => ({ role: "tool", tool_call_id: String(i), content: "x".repeat(1990) });
	const pair = (i) => [
		{ role: "assistant", content: "", tool_calls: [{ id: String(i), type: "function", function: { name: "t", arguments: "{}" } }] },
		big(i),
	];
	const window = chatWindow([{ role: "user", content: "start" }, ...Array.from({ length: 30 }, (_, i) => pair(i)).flat()]);
	assert.ok(JSON.stringify(window).length <= 20_000);
	assert.equal(window[0].content, "start");
	assert.equal(window.at(-1).tool_call_id, "29"); // newest kept, oldest middle ones dropped
	const calls = Array.from({ length: 12 }, (_, i) => ({ type: "toolCall", id: `c${i}`, name: "bash", arguments: { command: "y".repeat(1900) } }));
	const reply = toChatMessage({ role: "assistant", content: calls });
	assert.equal(reply.tool_calls.length, 12);
	assert.ok(JSON.stringify(reply).length < 5000, "a reply with many calls stays far under the 20,000 cap");
});

test("a generation's own reply keeps its full length; only history messages are capped at 2,000", () => {
	const long = { role: "assistant", content: [{ type: "text", text: "r".repeat(6000) }] };
	assert.equal(toChatMessage(long, MAX_REPLY_CHARS).content.length, 6000);
	assert.ok(toChatMessage(long).content.length < 2100);
});

test("an assistant message with no text and no tool calls (error, abort) is no chat message", () => {
	assert.equal(toChatMessage({ role: "assistant", content: [] }), undefined);
	assert.equal(toChatMessage({ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] }), undefined);
});

test("many tool calls have no per-call floor, and an oversized input is still clipped to the field cap", async () => {
	const calls = Array.from({ length: 150 }, (_, i) => ({
		type: "toolCall",
		id: `toolu_${String(i).padStart(24, "0")}`,
		name: "bash",
		arguments: { command: "y".repeat(5000) },
	}));
	const reply = toChatMessage({ role: "assistant", content: calls });
	assert.ok(JSON.stringify(reply).length < 20_000, "150 ordinary calls stay a chat object under the field cap");

	// Pathological ids/names can still outgrow it; what is sent is clipped regardless.
	const cap = 20_000 + "… (truncated)".length + 2;
	const wild = calls.map((c) => ({ ...c, id: "i".repeat(300), name: "n".repeat(300) }));
	const huge = (role) => ({ role, content: "z".repeat(15_000) });
	const stub = await stubLangfuse();
	const trace = client(stub.baseUrl).startTrace({ sessionId: "s", channelId: "SESSION-s" });
	const t = new Date("2026-07-30T10:00:00.000Z");
	trace.recordGeneration({
		startTime: t,
		endTime: t,
		messages: [huge("user"), huge("tool")],
		output: toChatMessage({ role: "assistant", content: wild }, MAX_REPLY_CHARS),
		usage,
	});
	await trace.flush();
	const gen = childSpanOfType(getSpans(stub.payloads[0]), "generation");
	assert.ok(getAttr(gen, "langfuse.observation.input").length <= cap);
	// An oversized structure degrades to a truncated JSON string (see "oversized structured payloads").
	const out = jsonAttr(gen, "langfuse.observation.output");
	assert.equal(typeof out, "string");
	assert.ok(out.length <= cap);
});

test("with payload capture off a hook never sees the user's message, and its values are capped", async () => {
	let seen;
	setLangfuseHook({ attributes: (start) => ((seen = start.input), { "langfuse.trace.metadata.note": "z".repeat(5000) }) });
	try {
		const stub = await stubLangfuse();
		const trace = client(stub.baseUrl, { captureIo: false }).startTrace({ sessionId: "s", channelId: "SESSION-s", input: "private" });
		await trace.flush();
		assert.equal(seen, undefined);
		assert.ok(getAttr(rootSpan(getSpans(stub.payloads[0])), "langfuse.trace.metadata.note").length < 2100);
	} finally {
		setLangfuseHook(undefined);
	}
});

test("a generation with messages sends them as a chat array input; capture off drops it", async () => {
	const messages = [toChatMessage({ role: "user", content: "plan Bali" })];
	const output = toChatMessage({ role: "assistant", content: [{ type: "text", text: "Here you go" }] });
	const t = new Date("2026-07-30T10:00:00.000Z");
	for (const captureIo of [true, false]) {
		const stub = await stubLangfuse();
		const trace = client(stub.baseUrl, { captureIo }).startTrace({ sessionId: "s", channelId: "SESSION-s" });
		trace.recordGeneration({ startTime: t, endTime: t, messages, output, usage });
		await trace.flush();
		const gen = childSpanOfType(getSpans(stub.payloads[0]), "generation");
		if (captureIo) {
			assert.deepEqual(jsonAttr(gen, "langfuse.observation.input"), [{ role: "user", content: "plan Bali" }]);
			assert.deepEqual(jsonAttr(gen, "langfuse.observation.output"), { role: "assistant", content: "Here you go" });
		} else {
			assert.equal(getAttr(gen, "langfuse.observation.input"), undefined);
			assert.equal(getAttr(gen, "langfuse.observation.output"), undefined);
			assert.ok(jsonAttr(gen, "langfuse.observation.usage_details"), "usage is kept when capture is off");
		}
	}
});

// -- Override hook (IRIS_LANGFUSE_HOOK) -------------------------------------------

async function flushOne(baseUrl, start = {}) {
	const trace = client(baseUrl).startTrace({ sessionId: "session-1", channelId: "SESSION-session-1", userId: "api", ...start });
	const t = new Date("2026-07-30T10:00:00.000Z");
	trace.recordTool({ name: "bash", startTime: t, endTime: t, input: {}, output: "ok" });
	trace.end({ output: "done" });
	await trace.flush();
	return trace;
}

test("a hook can replace, add and remove attributes on every span", async () => {
	setLangfuseHook({
		attributes: (start, defaults) => {
			assert.equal(defaults["langfuse.session.id"], "session-1");
			assert.equal(start.channelId, "SESSION-session-1");
			return { "langfuse.session.id": `thread-${defaults["langfuse.session.id"]}`, "langfuse.trace.metadata.team": "ops", "langfuse.user.id": "" };
		},
	});
	try {
		const stub = await stubLangfuse();
		const trace = await flushOne(stub.baseUrl);
		// The trace reports what its spans carry.
		assert.equal(trace.sessionId, "thread-session-1");
		const spans = getSpans(stub.payloads[0]);
		const root = rootSpan(spans);
		assert.equal(getAttr(root, "langfuse.trace.metadata.sessionId"), "thread-session-1");
		for (const span of [root, childSpanNamed(spans, "bash")]) {
			assert.equal(getAttr(span, "langfuse.session.id"), "thread-session-1");
			assert.equal(getAttr(span, "langfuse.trace.metadata.team"), "ops");
			assert.equal(getAttr(span, "langfuse.user.id"), undefined);
			assert.equal(getAttr(span, "langfuse.environment"), "test");
		}
	} finally {
		setLangfuseHook(undefined);
	}
});

test("a hook that throws leaves the defaults and never breaks the trace", async () => {
	setLangfuseHook({
		attributes: () => {
			throw new Error("boom");
		},
	});
	try {
		const stub = await stubLangfuse();
		const trace = await flushOne(stub.baseUrl);
		assert.equal(trace.sessionId, "session-1");
		const tool = childSpanNamed(getSpans(stub.payloads[0]), "bash");
		assert.equal(getAttr(tool, "langfuse.session.id"), "session-1");
		assert.equal(getAttr(tool, "langfuse.user.id"), "api");
	} finally {
		setLangfuseHook(undefined);
	}
});

test("an async hook is refused: defaults kept, its rejection never goes unhandled", async () => {
	for (const make of [() => Promise.resolve({ "langfuse.session.id": "late" }), () => Promise.reject(new Error("lookup failed"))]) {
		setLangfuseHook({ attributes: () => make() });
		try {
			const stub = await stubLangfuse();
			assert.equal((await flushOne(stub.baseUrl)).sessionId, "session-1");
			// Let a rejection surface; node --test fails the file on an unhandled one.
			await new Promise((r) => setImmediate(r));
		} finally {
			setLangfuseHook(undefined);
		}
	}
});

test("a hook cannot set core-owned keys, cannot drop the session, and its metadata wins without duplicates", async () => {
	setLangfuseHook({
		attributes: () => ({
			"langfuse.observation.type": "span",
			"langfuse.trace.tags": "team-a",
			"langfuse.session.id": "",
			"langfuse.trace.metadata.channelName": "from-hook",
		}),
	});
	try {
		const stub = await stubLangfuse();
		await flushOne(stub.baseUrl, { metadata: { channelName: "from-core" }, transportId: "web" });
		const spans = getSpans(stub.payloads[0]);
		const root = rootSpan(spans);
		const tool = childSpanNamed(spans, "bash");
		assert.equal(getAttr(tool, "langfuse.observation.type"), "tool");
		assert.equal(tool.attributes.filter((a) => a.key === "langfuse.observation.type").length, 1);
		assert.deepEqual(getAttr(root, "langfuse.trace.tags"), ["iris", "transport:web"]);
		assert.equal(getAttr(root, "langfuse.session.id"), "session-1");
		const channelNames = root.attributes.filter((a) => a.key === "langfuse.trace.metadata.channelName");
		assert.deepEqual(channelNames.map((a) => a.value.stringValue), ["from-hook"]);
	} finally {
		setLangfuseHook(undefined);
	}
});

test("a hook can remove trace metadata core writes on the root (e.g. channelName)", async () => {
	setLangfuseHook({ attributes: () => ({ "langfuse.trace.metadata.channelName": "" }) });
	try {
		const stub = await stubLangfuse();
		await flushOne(stub.baseUrl, { metadata: { channelName: "secret-channel" } });
		const root = rootSpan(getSpans(stub.payloads[0]));
		assert.equal(getAttr(root, "langfuse.trace.metadata.channelName"), undefined);
		assert.equal(getAttr(root, "langfuse.trace.metadata.channelId"), "SESSION-session-1", "other metadata stays");
	} finally {
		setLangfuseHook(undefined);
	}
});

test("a hook gets copies: mutating them changes neither the trace nor the caller's objects", async () => {
	const metadata = { channelName: "c" };
	const tags = ["t1"];
	setLangfuseHook({
		attributes: (start) => {
			start.tags.push("x");
			delete start.metadata.channelName;
			start.input = "changed";
			return {};
		},
	});
	try {
		const stub = await stubLangfuse();
		await flushOne(stub.baseUrl, { metadata, tags, input: "original" });
		const root = rootSpan(getSpans(stub.payloads[0]));
		assert.deepEqual(getAttr(root, "langfuse.trace.tags"), ["iris", "t1"]);
		assert.equal(getAttr(root, "langfuse.trace.metadata.channelName"), "c");
		assert.equal(jsonAttr(root, "langfuse.observation.input"), "original");
		assert.deepEqual([metadata, tags], [{ channelName: "c" }, ["t1"]]);
	} finally {
		setLangfuseHook(undefined);
	}
});

test("loadLangfuseHook imports the named module, and falls back on a bad path or export", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lf-hook-"));
	const good = join(dir, "hook.mjs");
	writeFileSync(good, 'export function attributes() { return { "langfuse.session.id": "from-file" }; }\n');
	const noExport = join(dir, "empty.mjs");
	writeFileSync(noExport, "export const nothing = 1;\n");
	try {
		await loadLangfuseHook(good);
		let stub = await stubLangfuse();
		assert.equal((await flushOne(stub.baseUrl)).sessionId, "from-file");

		for (const path of [join(dir, "missing.mjs"), noExport]) {
			await loadLangfuseHook(path); // logs a warning, clears the previous hook
			stub = await stubLangfuse();
			assert.equal((await flushOne(stub.baseUrl)).sessionId, "session-1");
		}

		await loadLangfuseHook(undefined); // unset: defaults, no warning
		stub = await stubLangfuse();
		assert.equal((await flushOne(stub.baseUrl)).sessionId, "session-1");
	} finally {
		setLangfuseHook(undefined);
	}
});

test("loadLangfuseHook accepts a default-exported attributes function", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lf-hook-"));
	const path = join(dir, "default.mjs");
	writeFileSync(path, 'export default function attributes() { return { "langfuse.session.id": "from-default" }; }\n');
	try {
		await loadLangfuseHook(path);
		const stub = await stubLangfuse();
		assert.equal((await flushOne(stub.baseUrl)).sessionId, "from-default");
	} finally {
		setLangfuseHook(undefined);
	}
});

test("a hook module that never finishes loading cannot block startup", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lf-hook-"));
	const path = join(dir, "hang.mjs");
	writeFileSync(path, 'await new Promise(() => {});\nexport function attributes() { return { "langfuse.session.id": "late" }; }\n');
	try {
		const started = Date.now();
		await loadLangfuseHook(path, 100);
		assert.ok(Date.now() - started < 2000, "load gave up after the timeout");
		const stub = await stubLangfuse();
		assert.equal((await flushOne(stub.baseUrl)).sessionId, "session-1");
	} finally {
		setLangfuseHook(undefined);
	}
});

test("LANGFUSE_CAPTURE_IO=false drops payloads but keeps usage and cost", async () => {
	assert.equal(
		langfuseConfigFromEnv({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" }).captureIo,
		true,
	);
	assert.equal(
		langfuseConfigFromEnv({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk", LANGFUSE_CAPTURE_IO: "false" })
			.captureIo,
		false,
	);

	const stub = await stubLangfuse();
	const trace = client(stub.baseUrl, { captureIo: false }).startTrace({
		sessionId: "s",
		channelId: "SESSION-s",
		input: "secret question",
	});
	const now = new Date();
	trace.recordTool({ name: "bash", startTime: now, endTime: now, input: { cmd: "cat /iris/.env" }, output: "TOKEN=..." });
	trace.recordGeneration({ startTime: now, endTime: now, output: "secret answer", usage });
	trace.end({ output: "secret answer", usage });
	await trace.flush();

	const spans = getSpans(stub.payloads[0]);
	const wire = JSON.stringify(spans);
	assert.ok(!wire.includes("secret"), "no payload text should reach the wire");

	// IO attributes must be absent on all spans.
	for (const span of spans) {
		assert.equal(getAttr(span, "langfuse.observation.input"), undefined, `${span.name} should carry no input`);
		assert.equal(getAttr(span, "langfuse.observation.output"), undefined, `${span.name} should carry no output`);
		assert.equal(getAttr(span, "langfuse.trace.input"), undefined, "root span should carry no trace input");
		assert.equal(getAttr(span, "langfuse.trace.output"), undefined, "root span should carry no trace output");
	}

	// Telemetry survives.
	const gen = childSpanOfType(spans, "generation");
	assert.equal(jsonAttr(gen, "langfuse.observation.usage_details").input, 100);
	assert.equal(jsonAttr(gen, "langfuse.observation.cost_details").total, 0.0033);

	const tool = childSpanNamed(spans, "bash");
	assert.equal(tool.name, "bash");

	const root = rootSpan(spans);
	assert.equal(getAttr(root, "langfuse.trace.metadata.totalCostUsd"), "0.0033");
});

test("failing tool calls are flagged ERROR", async () => {
	const stub = await stubLangfuse();
	const trace = client(stub.baseUrl).startTrace({ sessionId: "s", channelId: "SESSION-s" });
	const now = new Date();
	trace.recordTool({ name: "bash", startTime: now, endTime: now, output: "boom", isError: true });
	await trace.flush();
	const tool = childSpanNamed(getSpans(stub.payloads[0]), "bash");
	assert.equal(getAttr(tool, "langfuse.observation.level"), "ERROR");
});

test("oversized payloads are truncated", async () => {
	const stub = await stubLangfuse();
	const trace = client(stub.baseUrl).startTrace({ sessionId: "s", channelId: "SESSION-s" });
	const now = new Date();
	trace.recordTool({ name: "bash", startTime: now, endTime: now, output: "x".repeat(50_000) });
	await trace.flush();
	const tool = childSpanNamed(getSpans(stub.payloads[0]), "bash");
	// output is a JSON string — parse it to get the clipped string.
	const output = jsonAttr(tool, "langfuse.observation.output");
	assert.ok(output.length < 21_000, "tool output should be clipped");
	assert.ok(output.endsWith("(truncated)"));
});

test("oversized structured payloads are truncated too", async () => {
	const stub = await stubLangfuse();
	const trace = client(stub.baseUrl).startTrace({ sessionId: "s", channelId: "SESSION-s" });
	const now = new Date();
	// Tool args arrive as objects — a fat member must not slip past the cap.
	trace.recordTool({ name: "write", startTime: now, endTime: now, input: { path: "/x", content: "y".repeat(50_000) } });
	await trace.flush();
	const tool = childSpanNamed(getSpans(stub.payloads[0]), "write");
	// Oversized object degrades to a clipped string, then JSON-encoded.
	const input = jsonAttr(tool, "langfuse.observation.input");
	assert.equal(typeof input, "string", "oversized args degrade to a clipped string");
	assert.ok(input.length < 21_000);
	assert.ok(input.endsWith("(truncated)"));
});

test("small structured payloads pass through unchanged", async () => {
	const stub = await stubLangfuse();
	const trace = client(stub.baseUrl).startTrace({ sessionId: "s", channelId: "SESSION-s" });
	const now = new Date();
	trace.recordTool({ name: "bash", startTime: now, endTime: now, input: { cmd: "ls", n: 1, ok: true } });
	await trace.flush();
	const tool = childSpanNamed(getSpans(stub.payloads[0]), "bash");
	assert.deepEqual(jsonAttr(tool, "langfuse.observation.input"), { cmd: "ls", n: 1, ok: true });
});

test("circular payloads neither throw nor sink the event", async () => {
	const stub = await stubLangfuse();
	const trace = client(stub.baseUrl).startTrace({ sessionId: "s", channelId: "SESSION-s" });
	const now = new Date();
	const circular = { name: "loop" };
	circular.self = circular;
	trace.recordTool({ name: "bash", startTime: now, endTime: now, input: circular });
	await trace.flush();
	const tool = childSpanNamed(getSpans(stub.payloads[0]), "bash");
	assert.equal(jsonAttr(tool, "langfuse.observation.input"), "[unserializable]");
});

test("flush resolves without throwing when Langfuse errors or is unreachable", async () => {
	const failing = await stubLangfuse({ status: 500 });
	const errored = client(failing.baseUrl).startTrace({ sessionId: "s", channelId: "SESSION-s" });
	errored.end({ output: "x" });
	await errored.flush(); // must not reject

	const dead = client("http://127.0.0.1:1"); // nothing listening
	const unreachable = dead.startTrace({ sessionId: "s", channelId: "SESSION-s" });
	unreachable.end({ output: "x" });
	await unreachable.flush(); // must not reject
});

test("an oversized batch is split across requests instead of dropped", async () => {
	const stub = await stubLangfuse();
	const trace = client(stub.baseUrl).startTrace({ sessionId: "s", channelId: "SESSION-s" });
	const now = new Date();
	// ~20 KB of clipped output each — enough of them to blow past one request.
	for (let i = 0; i < 200; i++) {
		trace.recordTool({ name: `bash-${i}`, startTime: now, endTime: now, output: "x".repeat(30_000) });
	}
	trace.end({ output: "done" });
	await trace.flush();

	assert.ok(stub.payloads.length > 1, `expected multiple requests, got ${stub.payloads.length}`);
	const allSpans = stub.payloads.flatMap((p) => getSpans(p));
	const toolSpans = allSpans.filter((s) => s.parentSpanId);
	assert.equal(toolSpans.length, 200, "no observation may be dropped");
	assert.ok(!rootSpan(getSpans(stub.payloads[0])).parentSpanId, "root span lands in the first request");
	for (const payload of stub.payloads) {
		assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 3_000_000, "each request stays under the size cap");
	}
});

test("flush ships only new events on a second call", async () => {
	const stub = await stubLangfuse();
	const trace = client(stub.baseUrl).startTrace({ sessionId: "s", channelId: "SESSION-s" });
	const now = new Date();
	trace.recordTool({ name: "read", startTime: now, endTime: now });
	await trace.flush();
	await trace.flush();
	assert.equal(stub.payloads.length, 2);
	// Second flush re-sends root span only — child spans are not duplicated.
	const secondSpans = getSpans(stub.payloads[1]);
	assert.equal(secondSpans.length, 1);
	assert.ok(!secondSpans[0].parentSpanId, "second flush contains only the root span");
});

test("getLangfuseClient is a no-op without env configuration", () => {
	const saved = { pk: process.env.LANGFUSE_PUBLIC_KEY, sk: process.env.LANGFUSE_SECRET_KEY };
	delete process.env.LANGFUSE_PUBLIC_KEY;
	delete process.env.LANGFUSE_SECRET_KEY;
	setLangfuseClient(undefined);
	try {
		assert.equal(getLangfuseClient(), undefined);
	} finally {
		if (saved.pk) process.env.LANGFUSE_PUBLIC_KEY = saved.pk;
		if (saved.sk) process.env.LANGFUSE_SECRET_KEY = saved.sk;
		setLangfuseClient(undefined);
	}
});

test("chatWindow never leaves orphaned tool messages", () => {
	const call = (id) => ({ id, type: "function", function: { name: "t", arguments: "{}" } });
	const msgs = [{ role: "user", content: "go" }];
	for (let i = 0; i < 30; i++) {
		msgs.push({ role: "assistant", content: "", tool_calls: [call(`c${i}`)] });
		msgs.push({ role: "tool", tool_call_id: `c${i}`, content: "r" });
	}
	const window = chatWindow(msgs);
	const called = new Set();
	for (const m of window) {
		for (const c of m.tool_calls ?? []) called.add(c.id);
		if (m.role === "tool") assert.ok(called.has(m.tool_call_id), "tool result has its call");
	}
	for (const m of window) for (const c of m.tool_calls ?? []) assert.ok(window.some((t) => t.tool_call_id === c.id));
});

test("a reply with large text and large tool arguments stays a chat object", () => {
	const reply = toChatMessage(
		{
			role: "assistant",
			content: [
				{ type: "text", text: "x".repeat(30000) },
				{ type: "toolCall", id: "a", name: "t", arguments: { v: "y".repeat(30000) } },
			],
		},
		MAX_REPLY_CHARS,
	);
	assert.ok(JSON.stringify(reply).length < 20000);
});
