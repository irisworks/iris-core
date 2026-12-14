import { describe, expect, it, vi } from "vitest";
import {
	chatWindow,
	chunkSpans,
	clip,
	LangfuseClient,
	langfuseConfig,
	MAX_REPLY_CHARS,
	strAttr,
	toChatMessage,
	toNano,
	type ChatMessage,
	type LangfuseConfig,
	type OtelSpan,
} from "../src/langfuse";

const keys = { LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" };

describe("langfuseConfig", () => {
	it("is off without both keys, or when switched off", () => {
		expect(langfuseConfig({})).toBeUndefined();
		expect(langfuseConfig({ LANGFUSE_PUBLIC_KEY: "pk" })).toBeUndefined();
		expect(langfuseConfig({ ...keys, LANGFUSE_ENABLED: "false" })).toBeUndefined();
		expect(langfuseConfig({ ...keys, LANGFUSE_ENABLED: "0" })).toBeUndefined();
	});

	it("uses core's defaults and names", () => {
		expect(langfuseConfig(keys)).toEqual({
			baseUrl: "https://cloud.langfuse.com",
			publicKey: "pk",
			secretKey: "sk",
			environment: undefined,
			release: undefined,
			timeoutMs: 5000,
			captureIo: true,
		});
		expect(
			langfuseConfig({ ...keys, LANGFUSE_BASE_URL: "https://lf.example.com//", LANGFUSE_ENVIRONMENT: "staging", LANGFUSE_RELEASE: "r1", LANGFUSE_TIMEOUT_MS: "1500", LANGFUSE_CAPTURE_IO: "false" }),
		).toMatchObject({ baseUrl: "https://lf.example.com", environment: "staging", release: "r1", timeoutMs: 1500, captureIo: false });
		expect(langfuseConfig({ ...keys, LANGFUSE_HOST: "https://a", LANGFUSE_BASE_URL: "https://b" })?.baseUrl).toBe("https://a");
		expect(langfuseConfig({ ...keys, LANGFUSE_TIMEOUT_MS: "nope" })?.timeoutMs).toBe(5000);
	});
});

describe("toChatMessage", () => {
	it("maps user, assistant (with tool calls) and tool result messages", () => {
		expect(toChatMessage({ role: "user", content: "hi" })).toEqual({ role: "user", content: "hi" });
		expect(toChatMessage({ role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "done" }] })).toEqual({ role: "tool", tool_call_id: "c1", content: "done" });
		expect(
			toChatMessage({ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "ok" }, { type: "toolCall", id: "c1", name: "write", arguments: { path: "/a" } }] }),
		).toEqual({ role: "assistant", content: "ok", tool_calls: [{ id: "c1", type: "function", function: { name: "write", arguments: '{"path":"/a"}' } }] });
	});

	it("skips an assistant message with nothing to show, and anything that is not a chat message", () => {
		expect(toChatMessage({ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] })).toBeUndefined();
		expect(toChatMessage({ role: "system", content: "x" })).toBeUndefined();
		expect(toChatMessage(null)).toBeUndefined();
	});

	it("caps a long message and marks the cut", () => {
		expect(toChatMessage({ role: "user", content: "x".repeat(3000) })?.content).toMatch(/^x{2000}… \(truncated\)$/);
		expect(MAX_REPLY_CHARS).toBeLessThan(20000);
	});
});

describe("chatWindow", () => {
	const user = (n: number): ChatMessage => ({ role: "user", content: `m${n}` });

	it("keeps the first message and the latest ones, at most 40", () => {
		const window = chatWindow(Array.from({ length: 100 }, (_, i) => user(i)));
		expect(window).toHaveLength(40);
		expect(window[0].content).toBe("m0");
		expect(window.at(-1)?.content).toBe("m99");
	});

	it("drops a tool result whose call was cut off, and a call whose result was", () => {
		const call = (id: string): ChatMessage => ({ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "t", arguments: "{}" } }] });
		const result = (id: string): ChatMessage => ({ role: "tool", tool_call_id: id, content: "r" });
		expect(chatWindow([user(0), result("orphan"), call("a"), result("a"), call("lost")])).toEqual([user(0), call("a"), result("a"), { role: "assistant", content: "" }]);
	});
});

describe("payload helpers", () => {
	it("clips an oversized structure to a truncated string and leaves small values alone", () => {
		expect(clip({ a: 1 })).toEqual({ a: 1 });
		expect(clip({ content: "x".repeat(30000) })).toMatch(/… \(truncated\)$/);
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		expect(clip(circular)).toBe("[unserializable]");
	});

	it("writes nanoseconds as a string without losing precision, and never throws on a bad time", () => {
		expect(toNano(1797235281176)).toBe("1797235281176000000");
		expect(() => toNano(Number.NaN)).not.toThrow();
		expect(() => toNano(Number.POSITIVE_INFINITY)).not.toThrow();
	});
});

const span = (name: string, size = 10): OtelSpan => ({
	traceId: "t",
	spanId: "s",
	name,
	kind: 1,
	startTimeUnixNano: "0",
	endTimeUnixNano: "0",
	attributes: [strAttr("pad", "x".repeat(size))],
	status: {},
});

describe("LangfuseClient", () => {
	const config: LangfuseConfig = { baseUrl: "https://lf.example.com", publicKey: "pk", secretKey: "sk", environment: "staging", timeoutMs: 1000, captureIo: true };

	it("posts OTLP JSON with basic auth and the environment on the resource", async () => {
		const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
		await new LangfuseClient(config, fetchImpl as unknown as typeof fetch).send([span("root")]);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://lf.example.com/api/public/otel/v1/traces");
		expect((init.headers as Record<string, string>).authorization).toBe(`Basic ${btoa("pk:sk")}`);
		const body = JSON.parse(init.body as string);
		expect(body.resourceSpans[0].resource.attributes).toContainEqual(strAttr("langfuse.environment", "staging"));
		expect(body.resourceSpans[0].scopeSpans[0].spans[0].name).toBe("root");
	});

	it("calls the global fetch as a plain function, not as a method of the client", async () => {
		// In a Worker a fetch called as `client.fetchImpl(...)` throws "Illegal invocation".
		let receiver: unknown = "unset";
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async function (this: unknown) {
			receiver = this;
			return new Response("{}");
		});
		await new LangfuseClient(config).send([span("root")]);
		expect(spy).toHaveBeenCalledTimes(1);
		expect(receiver).toBeUndefined();
		spy.mockRestore();
	});

	it("never throws, and warns once per streak of failures", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const down = vi.fn(async () => new Response("no", { status: 503 }));
		const client = new LangfuseClient(config, down as unknown as typeof fetch);
		await client.send([span("a")]);
		await client.send([span("b")]);
		expect(warn).toHaveBeenCalledTimes(1);

		const broken = new LangfuseClient(config, (async () => { throw new Error("offline"); }) as unknown as typeof fetch);
		await expect(broken.send([span("a")])).resolves.toBeUndefined();
		warn.mockRestore();
	});

	it("splits a trace over the size budget into several requests, root first", () => {
		const chunks = chunkSpans([span("root"), span("a", 1_500_000), span("b", 1_500_000), span("c")]);
		expect(chunks.map((chunk) => chunk.map((s) => s.name))).toEqual([["root", "a"], ["b", "c"]]);
	});
});
