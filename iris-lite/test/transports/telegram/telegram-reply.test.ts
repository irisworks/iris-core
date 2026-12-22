import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { registerSecretValue } from "@irisworks/iris-runtime/redact";
import { describe, expect, it, vi } from "vitest";
import { fileTools } from "../../../src/tools/files";
import { irisRegistry } from "../../../src/agent/iris-registry";
import { answerText, callTelegram, chatTarget, commandOf, deliverAnswer, EMPTY_ANSWER_REPLY, replyFor, runCommand, TelegramReplies, TRUNCATED_ANSWER_SUFFIX } from "../../../src/transports/telegram/telegram-reply";
import { fakeMemory } from "../../fake-memory";
import { nodeWorkspace } from "../../node-workspace";

const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });

// A fetch that plays these responses in order, and records what was sent.
function fakeFetch(...responses: Response[]) {
	const calls: { method: string; body: any }[] = [];
	const fn = vi.fn(async (url: any, init: any) => {
		calls.push({ method: String(url).split("/").pop()!, body: JSON.parse(init.body) });
		return responses.shift() ?? json(200, { ok: true });
	});
	return { fn: fn as unknown as typeof fetch, calls };
}
const noSleep = vi.fn(async (_ms: number) => {});
const api = (f: ReturnType<typeof fakeFetch>) => ({ token: "T", fetch: f.fn, sleep: noSleep });
const memoryStore = () => {
	let id: number | undefined;
	return { get: () => id, set: (v: number) => void (id = v) };
};

describe("helpers", () => {
	it("maps a conversation name back to its chat", () => {
		expect(chatTarget("tg-42")).toEqual({ chatId: 42 });
		expect(chatTarget("tg-n1001234")).toEqual({ chatId: -1001234 });
		expect(chatTarget("tg-n1001234-7")).toEqual({ chatId: -1001234, threadId: 7 });
		expect(chatTarget("web-1")).toBeUndefined();
	});
	it("recognises only /reset, /stop and /compact", () => {
		expect(commandOf("/reset")).toBe("reset");
		expect(commandOf(" /STOP@iris_bot now")).toBe("stop");
		expect(commandOf("/compact")).toBe("compact");
		expect(commandOf("/resetting")).toBeUndefined();
		expect(commandOf("please /reset")).toBeUndefined();
	});
	it("takes the text parts of an assistant message", () => {
		expect(answerText([{ role: "assistant", content: [{ type: "text", text: "Hi " }, { type: "toolCall" }, { type: "text", text: "there" }] }])).toBe("Hi there");
	});

	// IRIS-324: on the Workers AI lane, the gpt-oss "Harmony" chat format's special tokens
	// (channel delimiters) have leaked into a reply as raw text - the model wire passes
	// `delta.content` through with no awareness of that format. Stripped here as a backstop,
	// since the real fix belongs in the model wire's own parsing, not in Iris Lite.
	it("strips a leaked Harmony-format special token instead of showing it raw", () => {
		expect(answerText([{ role: "assistant", content: [{ type: "text", text: "<|start|>assistant<|channel|>final<|message|>Hi there" }] }])).toBe(
			"assistantfinalHi there",
		);
	});
});

describe("replyFor", () => {
	it("sends the answer's text as is, with no empty reason", () => {
		expect(replyFor([{ role: "assistant", content: [{ type: "text", text: "Hi" }] }])).toEqual({ text: "Hi" });
	});
	it("falls back to the notice when the message has no text, and says why (never the text itself)", () => {
		const toolOnly = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "memory" }] };
		expect(replyFor([toolOnly])).toEqual({ text: EMPTY_ANSWER_REPLY, logReason: "stopReason=toolUse parts=toolCall" });
		const cutOff = { role: "assistant", stopReason: "length", content: [{ type: "thinking", thinking: "secret plan" }, { type: "text", text: "  " }] };
		const { logReason } = replyFor([cutOff]);
		expect(logReason).toBe("stopReason=length parts=thinking+text");
		expect(logReason).not.toContain("secret plan");
	});
	// IRIS-326: a long answer can run out of the model's own output-token budget mid-sentence.
	// Unlike the empty case above, there IS real text here - it just isn't the whole answer.
	it("appends a cut-short notice and logs it when there is real text but the model hit its output limit", () => {
		const cutMidSentence = { role: "assistant", stopReason: "length", content: [{ type: "text", text: "The history of tea begins" }] };
		expect(replyFor([cutMidSentence])).toEqual({
			text: `The history of tea begins${TRUNCATED_ANSWER_SUFFIX}`,
			logReason: "stopReason=length parts=text",
		});
	});
	it("does not append the cut-short notice for a normal, complete answer", () => {
		const complete = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All done." }] };
		expect(replyFor([complete])).toEqual({ text: "All done." });
	});
	it("only checks the LAST assistant message for a length cutoff (an earlier tool-calling round is not the final answer)", () => {
		const toolRound = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "memory" }] };
		const finalAnswer = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Saved." }] };
		expect(replyFor([toolRound, finalAnswer])).toEqual({ text: "Saved." });
	});
	it("sends nothing for an answer the owner stopped, but still logs it", () => {
		const stopped = { role: "assistant", stopReason: "aborted", content: [{ type: "toolCall" }] };
		expect(replyFor([stopped])).toEqual({ text: "", logReason: "stopReason=aborted parts=toolCall" });
	});
	it("puts a provider's error message (redacted) in the log reason", () => {
		registerSecretValue("sekrit-value-12345");
		const failed = { role: "assistant", stopReason: "error", content: [], errorMessage: "401 bad key sekrit-value-12345" };
		expect(replyFor([failed]).logReason).toBe("stopReason=error parts=none error=401 bad key [REDACTED-SECRET]");
	});
	it("handles no messages at all", () => {
		expect(replyFor([])).toEqual({ text: EMPTY_ANSWER_REPLY, logReason: "no assistant message" });
		expect(replyFor(undefined).logReason).toBe("no assistant message");
	});
	it("is delivered like any answer, once", async () => {
		const f = fakeFetch();
		const store = memoryStore();
		const replies = new TelegramReplies(api(f), { chatId: 5 }, store);
		await replies.deliver(3, replyFor([]).text);
		await replies.deliver(3, replyFor([]).text); // Pi asking again after a restart
		expect(f.calls).toHaveLength(1);
		expect(f.calls[0].body.text).toBe(EMPTY_ANSWER_REPLY);
		expect(store.get()).toBe(3);
	});
});

describe("deliverAnswer", () => {
	const toolOnly = [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall" }] }];
	it("logs why and sends the notice for an empty answer", async () => {
		const f = fakeFetch();
		const warn = vi.fn();
		await deliverAnswer(new TelegramReplies(api(f), { chatId: 5 }, memoryStore()), 4, toolOnly, warn);
		expect(warn).toHaveBeenCalledWith("telegram answer 4 had no text or was cut short (stopReason=toolUse parts=toolCall)");
		expect(f.calls.map((c) => c.body.text)).toEqual([EMPTY_ANSWER_REPLY]);
	});
	it("sends a real answer without a warning, and nothing for a stopped one", async () => {
		const f = fakeFetch();
		const warn = vi.fn();
		const replies = new TelegramReplies(api(f), { chatId: 5 }, memoryStore());
		await deliverAnswer(replies, 1, [{ role: "assistant", content: [{ type: "text", text: "ok" }] }], warn);
		await deliverAnswer(replies, 2, [{ role: "assistant", stopReason: "aborted", content: [] }], warn);
		expect(f.calls).toHaveLength(1);
		expect(warn).toHaveBeenCalledTimes(1); // only the stopped one is logged
	});
	// IRIS-326: a complete-but-truncated answer is still delivered (unlike the empty case), but logged.
	it("sends the cut-short answer with its notice, and logs it", async () => {
		const f = fakeFetch();
		const warn = vi.fn();
		const replies = new TelegramReplies(api(f), { chatId: 5 }, memoryStore());
		const cutShort = [{ role: "assistant", stopReason: "length", content: [{ type: "text", text: "The history of tea begins" }] }];
		await deliverAnswer(replies, 6, cutShort, warn);
		expect(f.calls.map((c) => c.body.text)).toEqual([`The history of tea begins${TRUNCATED_ANSWER_SUFFIX}`]);
		expect(warn).toHaveBeenCalledWith("telegram answer 6 had no text or was cut short (stopReason=length parts=text)");
	});
});

describe("approval prompts", () => {
	it("sends the prompt to the chat, redacted, and returns its message id", async () => {
		registerSecretValue("sekrit-value-12345");
		const f = fakeFetch(json(200, { ok: true, result: { message_id: 77 } }));
		const replies = new TelegramReplies(api(f), { chatId: 5, threadId: 9 }, memoryStore());
		expect(await replies.approval("run sekrit-value-12345?")).toBe(77);
		expect(f.calls).toHaveLength(1);
		expect(f.calls[0].body).toMatchObject({ chat_id: 5, message_thread_id: 9 });
		expect(f.calls[0].body.text).toBe("run [REDACTED-SECRET]?");
	});

	it("throws on an HTTP error, ok:false, or a missing message id (so no one waits on an unsent request)", async () => {
		for (const response of [json(500), json(200, { ok: false }), json(200, { ok: true, result: {} }), json(200, { ok: true, result: { message_id: "7" } })]) {
			const replies = new TelegramReplies(api(fakeFetch(response)), { chatId: 5 }, memoryStore());
			await expect(replies.approval("run it?")).rejects.toThrow("Telegram rejected the approval request.");
		}
	});
});

describe("sending", () => {
	it("sends a formatted answer as HTML, split into chunks in order", async () => {
		const f = fakeFetch();
		const replies = new TelegramReplies(api(f), { chatId: 5, threadId: 9 }, memoryStore());
		const lines = Array.from({ length: 300 }, (_, i) => `line ${i} **bold** ${"x".repeat(30)}`);
		await replies.deliver(10, lines.join("\n"));
		expect(f.calls.length).toBeGreaterThan(1);
		for (const call of f.calls) {
			expect(call.method).toBe("sendMessage");
			expect(call.body).toMatchObject({ chat_id: 5, message_thread_id: 9, parse_mode: "HTML" });
			expect(call.body.text.length).toBeLessThanOrEqual(4096);
		}
		expect(f.calls[0].body.text).toContain("<b>bold</b>");
		const all = f.calls.map((c) => c.body.text).join("\n");
		expect(all.indexOf("line 0 ")).toBeLessThan(all.indexOf("line 299 "));
	});

	it("redacts known secrets from everything it sends", async () => {
		registerSecretValue("sekrit-value-12345");
		const f = fakeFetch();
		const replies = new TelegramReplies(api(f), { chatId: 5 }, memoryStore());
		await replies.deliver(1, "the key is sekrit-value-12345 ok");
		await replies.notice("also sekrit-value-12345");
		const sent = JSON.stringify(f.calls);
		expect(sent).not.toContain("sekrit-value-12345");
		expect(sent).toContain("[REDACTED-SECRET]");
	});

	it("retries 429 (waiting what Telegram asks) and 5xx, then succeeds", async () => {
		noSleep.mockClear();
		const f = fakeFetch(json(429, { parameters: { retry_after: 3 } }), json(502), json(200));
		expect(await callTelegram(api(f), "sendMessage", { text: "x" })).toBe(true);
		expect(f.calls).toHaveLength(3);
		expect(noSleep.mock.calls[0][0]).toBe(3000);
	});

	it("keeps the backoff when a 429 body is not JSON, and tries typing only once", async () => {
		noSleep.mockClear();
		const f = fakeFetch(new Response("<html>slow down</html>", { status: 429 }), json(200));
		expect(await callTelegram(api(f), "sendMessage", {})).toBe(true);
		expect(noSleep.mock.calls[0][0]).toBe(500);
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		const g = fakeFetch(json(500));
		await new TelegramReplies(api(g), { chatId: 5 }, memoryStore()).typing();
		expect(g.calls).toHaveLength(1);
		err.mockRestore();
	});

	it("logs a permanent error and does not throw or retry", async () => {
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		const f = fakeFetch(json(400, { description: "chat not found" }));
		const store = memoryStore();
		await new TelegramReplies(api(f), { chatId: 5 }, store).deliver(1, "hello");
		expect(f.calls).toHaveLength(1);
		expect(err).toHaveBeenCalled();
		expect(JSON.stringify(err.mock.calls)).not.toContain("bot"); // the URL holds the token
		expect(store.get()).toBeUndefined(); // not delivered: the marker stays behind
		err.mockRestore();
	});

	it("gives up after repeated 5xx and network errors without throwing", async () => {
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		const down = vi.fn(async () => {
			throw new Error("network down");
		}) as unknown as typeof fetch;
		expect(await callTelegram({ token: "T", fetch: down, sleep: noSleep }, "sendMessage", {})).toBe(false);
		expect(down).toHaveBeenCalledTimes(5);
		err.mockRestore();
	});

	it("sends typing as a chat action", async () => {
		const f = fakeFetch();
		await new TelegramReplies(api(f), { chatId: 5 }, memoryStore()).typing();
		expect(f.calls[0]).toMatchObject({ method: "sendChatAction", body: { chat_id: 5, action: "typing" } });
	});
});

describe("delivery after an eviction", () => {
	it("sends an answer once when Pi asks again after it was delivered", async () => {
		const f = fakeFetch();
		const store = memoryStore(); // the object's storage: survives the eviction
		await new TelegramReplies(api(f), { chatId: 5 }, store).deliver(7, "answer");
		await new TelegramReplies(api(f), { chatId: 5 }, store).deliver(7, "answer"); // new instance, as after a restart
		expect(f.calls).toHaveLength(1);
	});

	it("sends again when the marker is behind (the object died before recording it)", async () => {
		const f = fakeFetch();
		const store = memoryStore();
		store.set(3); // an earlier answer
		await new TelegramReplies(api(f), { chatId: 5 }, store).deliver(7, "answer");
		expect(f.calls).toHaveLength(1);
		expect(store.get()).toBe(7);
	});
});

describe("commands", () => {
	it("runs the matching Pi call, then says so", async () => {
		const ops = { reset: vi.fn(async () => {}), stop: vi.fn(async () => true), compact: vi.fn(async () => {}) };
		const notice = vi.fn(async () => true);
		await runCommand("reset", ops, notice);
		await runCommand("stop", ops, notice);
		expect([ops.reset.mock.calls.length, ops.stop.mock.calls.length, ops.compact.mock.calls.length]).toEqual([1, 1, 0]);
		expect(notice).toHaveBeenCalledTimes(2);
	});
});

// The hook and the Pi calls the channel makes, on a real Harness (in-memory storage) and a scripted model.
describe("reply hook on a real Harness", () => {
	async function open(script: ReturnType<typeof fauxAssistantMessage>[]) {
		const faux = fauxProvider();
		faux.setResponses(script);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const answers: { id: number; text: string; messages: readonly unknown[] }[] = [];
		let requests = 0;
		const registry = await irisRegistry(
			{
				transportId: () => "telegram",
				constitutionOverride: async () => undefined,
				memory: fakeMemory(),
				fileTools: fileTools(nodeWorkspace()),
				onAnswer: (id, messages) => void answers.push({ id, text: answerText(messages), messages }),
				onRequest: () => void requests++,
			},
			{},
		);
		const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
		const root = await harness.root(ctx, { agent: { model: { provider: model.provider, modelId: model.id } } });
		return { root, answers, requests: () => requests, close: () => harness.close(ctx) };
	}
	const tool = () => fauxAssistantMessage(fauxToolCall("memory", { scope: "chat", action: "read" } as never), { stopReason: "toolUse" });

	it("hands the final answer, once, and signals each model request", async () => {
		const t = await open([tool(), fauxAssistantMessage("**done**")]);
		expect((await (await t.root.submit({ type: "input", content: "hi" }, ctx)).wait(ctx)).status).toBe("done");
		await vi.waitFor(() => expect(t.answers).toHaveLength(1)); // afterRun runs just after the submission settles
		expect(t.answers[0].text).toBe("**done**");
		expect(t.requests()).toBe(2); // run start + after the tool round
		await t.close();
	});

	it("gets the fallback notice when the run ends on a message with no text", async () => {
		const t = await open([tool(), fauxAssistantMessage("")]); // the tool ran, then the model said nothing
		await (await t.root.submit({ type: "input", content: "hi" }, ctx)).wait(ctx);
		await vi.waitFor(() => expect(t.answers).toHaveLength(1));
		expect(t.answers[0].text).toBe("");
		expect(replyFor(t.answers[0].messages).text).toBe(EMPTY_ANSWER_REPLY);
		await t.close();
	});

	it("an answer entry holds only the final message, so earlier text in the run cannot hide an empty ending", async () => {
		const withText = fauxAssistantMessage([{ type: "text", text: "Let me check" }, fauxToolCall("memory", { scope: "chat", action: "read" } as never)], { stopReason: "toolUse" });
		const t = await open([withText, fauxAssistantMessage("")]);
		await (await t.root.submit({ type: "input", content: "hi" }, ctx)).wait(ctx);
		await vi.waitFor(() => expect(t.answers).toHaveLength(1));
		expect(t.answers[0].messages).toHaveLength(1);
		expect(t.answers[0].text).toBe("");
		await t.close();
	});

	it("takes a message sent during a run with whenBusy: steer", async () => {
		const t = await open([tool(), fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		const a = await t.root.submit({ type: "input", content: "one" }, ctx);
		const b = await t.root.submit({ type: "input", content: "two", whenBusy: "steer" }, ctx);
		expect((await a.wait(ctx)).status).toBe("done");
		expect((await b.wait(ctx)).status).toBe("done");
		await t.close();
	});

	it("starts a new context on reset, and answer ids keep growing so the delivery marker stays valid", async () => {
		const t = await open([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await (await t.root.submit({ type: "input", content: "hi" }, ctx)).wait(ctx);
		await t.root.reset(undefined, ctx);
		await (await t.root.submit({ type: "input", content: "again" }, ctx)).wait(ctx);
		await vi.waitFor(() => expect(t.answers).toHaveLength(2));
		expect(t.answers[1].id).toBeGreaterThan(t.answers[0].id);
		await vi.waitFor(async () => expect((await t.root.entries({}, 100, undefined, ctx)).items.map((e) => e.kind)).toContain("pi.reset"));
		await t.close();
	});
});
