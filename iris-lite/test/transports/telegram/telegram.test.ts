import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import type { Env } from "../../../src/env";
import { irisRegistry } from "../../../src/agent/iris-registry";
import worker from "../../../src/router";
import { conversationName, TELEGRAM_OWNER_SETTING, TELEGRAM_WEBHOOK_SECRET } from "../../../src/transports/telegram/telegram";
import { fakeMemory } from "../../fake-memory";

const SECRET = "test-webhook-header";
const OWNER = { userId: 42, chatId: 42, username: "me" };

/** A fake workspace and conversation objects, recording what the webhook hands over. */
function setup(options: { owner?: unknown; secret?: string | undefined; failDelivery?: boolean; approvalResponded?: boolean } = {}) {
	const delivered: { name: string; text: string; operationId: string }[] = [];
	const files: { name: string; input: unknown; operationId: string }[] = [];
	const sessions: unknown[] = [];
	const approvalResponses: { text: string; replyToMessageId?: number; operationId: string }[] = [];
	const owner = "owner" in options ? options.owner : OWNER;
	const secret = "secret" in options ? options.secret : SECRET;
	const env = {
		IRIS_API_TOKEN: "s3cret",
		IRIS_WORKSPACE: {
			getByName: () => ({
				getSecret: async (name: string) => (name === TELEGRAM_WEBHOOK_SECRET ? secret : undefined),
				getSetting: async (key: string) => (key === TELEGRAM_OWNER_SETTING ? owner : undefined),
				createSession: async (input: unknown) => void sessions.push(input),
			}),
		},
		IRIS_CHANNEL: {
			getByName: (name: string) => ({
				respondToApproval: async (text: string, replyToMessageId: number | undefined, operationId: string) => {
					approvalResponses.push({ text, replyToMessageId, operationId });
					return options.approvalResponded ?? false;
				},
				receiveTelegramFile: async (input: unknown, operationId: string) => void files.push({ name, input, operationId }),
				receiveTelegram: async (text: string, operationId: string) => {
					if (options.failDelivery) throw new Error("object down");
					delivered.push({ name, text, operationId });
				},
			}),
		},
	} as unknown as Env;
	const post = (update: unknown, headers: Record<string, string> = { "X-Telegram-Bot-Api-Secret-Token": SECRET }, body?: string) =>
		worker.fetch(new Request("https://example.com/telegram/webhook", { method: "POST", body: body ?? JSON.stringify(update), headers }), env);
	return { env, post, delivered, sessions, files, approvalResponses };
}

const message = (extra: object = {}, chat: object = { id: 42, type: "private" }) => ({
	update_id: 1001,
	message: { message_id: 7, date: 1, chat, from: { id: 42, username: "me" }, text: "hello", ...extra },
});

describe("conversation names", () => {
	it("derives the object name from the message alone", () => {
		const name = (chatId: number, thread?: number) => conversationName({ chat: { id: chatId, type: "x" }, message_thread_id: thread });
		expect(name(42)).toBe("tg-42");
		expect(name(-100123456)).toBe("tg-n100123456"); // groups and supergroups have negative ids
		expect(name(-100123456, 9)).toBe("tg-n100123456-9"); // a forum topic
		expect(name(42, 3)).toBe("tg-42-3");
	});

	it("gives nothing for an id that cannot be a valid name", () => {
		expect(conversationName({ chat: { id: Number.NaN, type: "x" } })).toBeUndefined();
		expect(conversationName({ chat: { id: 1.5, type: "x" } })).toBeUndefined();
		expect(conversationName({ chat: undefined as never })).toBeUndefined();
	});
});

describe("approval buttons", () => {
	const tap = (extra: object = {}) => ({ update_id: 9, callback_query: { id: "cb1", from: { id: 42 }, data: "yes", message: { message_id: 8, chat: { id: 42, type: "private" } }, ...extra } });

	it("answers the prompt that was tapped", async () => {
		const t = setup({ approvalResponded: true });
		expect((await t.post(tap())).status).toBe(200);
		expect(t.approvalResponses).toEqual([{ text: "yes", replyToMessageId: 8, operationId: "9" }]);
		expect(t.delivered).toEqual([]);
	});

	it("ignores a tap from anyone but the owner, or with other data", async () => {
		const t = setup({ approvalResponded: true });
		await t.post(tap({ from: { id: 99 } }));
		await t.post(tap({ data: "maybe" }));
		expect(t.approvalResponses).toEqual([]);
	});
});

describe("POST /telegram/webhook", () => {
	it("never hands a /start <token> message to the agent, even from the owner", async () => {
		const t = setup();
		expect((await t.post(message({ text: "/start abc123" }))).status).toBe(200);
		expect(t.delivered).toEqual([]);
	});

	it("hands the owner's message to its conversation with the update id as the operation id", async () => {
		const t = setup();
		const response = await t.post(message());
		expect(response.status).toBe(200);
		expect(t.delivered).toEqual([{ name: "tg-42", text: "hello", operationId: "1001" }]);
		expect(t.sessions).toEqual([{ id: "tg-42", transport: "telegram", externalKey: "42" }]);
	});

	it("needs the secret header: wrong, missing, or no secret registered yet", async () => {
		const t = setup();
		expect((await t.post(message(), { "X-Telegram-Bot-Api-Secret-Token": "nope" })).status).toBe(401);
		expect((await t.post(message(), {})).status).toBe(401);
		const unregistered = setup({ secret: undefined });
		expect((await unregistered.post(message())).status).toBe(401);
		expect((await unregistered.post(message(), { "X-Telegram-Bot-Api-Secret-Token": "" })).status).toBe(401);
		expect([...t.delivered, ...unregistered.delivered]).toEqual([]);
	});

	it("answers only POST", async () => {
		const t = setup();
		expect((await worker.fetch(new Request("https://example.com/telegram/webhook", { method: "GET" }), t.env)).status).toBe(405);
	});

	it("ignores everyone but the owner, silently, with a 200 (nobody before a claim)", async () => {
		const stranger = setup();
		expect((await stranger.post(message({ from: { id: 99 } }))).status).toBe(200);
		expect((await stranger.post(message({ from: undefined }))).status).toBe(200);
		for (const owner of [undefined, null, {}, { userId: "42" }]) {
			const t = setup({ owner });
			expect((await t.post(message())).status).toBe(200);
			expect(t.delivered).toEqual([]);
			expect(t.sessions).toEqual([]);
		}
		expect(stranger.delivered).toEqual([]);
	});

	it("lets the owner talk in a group and in a forum topic, each its own conversation", async () => {
		const t = setup();
		await t.post({ ...message({}, { id: -100777, type: "supergroup" }), update_id: 1 });
		await t.post({ ...message({ message_thread_id: 5 }, { id: -100777, type: "supergroup" }), update_id: 2 });
		expect(t.delivered.map((d) => d.name)).toEqual(["tg-n100777", "tg-n100777-5"]);
		expect(t.sessions).toMatchObject([{ id: "tg-n100777", externalKey: "-100777" }, { id: "tg-n100777-5", externalKey: "-100777:5" }]);
	});

	it("passes a reply's quoted message along, and a caption as the text", async () => {
		const t = setup();
		await t.post(message({ reply_to_message: { message_id: 1, date: 1, chat: { id: 42, type: "private" }, from: { id: 5, username: "bot" }, text: "earlier" } }));
		expect(t.delivered[0].text).toBe('[Replying to @bot: "earlier"]\nhello');
	});

	it("routes approval replies to the conversation instead of submitting them as prompts", async () => {
		const t = setup({ approvalResponded: true });
		expect((await t.post(message({ text: "yes", reply_to_message: { message_id: 8 } }))).status).toBe(200);
		expect(t.approvalResponses).toEqual([{ text: "yes", replyToMessageId: 8, operationId: "1001" }]);
		expect(t.delivered).toEqual([]);
	});

	it("hands a file, with or without a caption, to its conversation to download (never the Worker)", async () => {
		const t = setup();
		await t.post({ ...message({ text: undefined, caption: "look at this", photo: [{ file_id: "s", width: 1, height: 1 }, { file_id: "big", width: 9, height: 9 }] }), update_id: 1002 });
		await t.post({ ...message({ text: undefined, voice: { file_id: "v" }, message_thread_id: 3 }), update_id: 1003 });
		expect(t.delivered).toEqual([]);
		expect(t.files).toMatchObject([
			{ name: "tg-42", operationId: "1002", input: { attachment: { kind: "photo", fileId: "big" }, caption: "look at this" } },
			{ name: "tg-42-3", operationId: "1003", input: { attachment: { kind: "voice", fileId: "v" }, caption: "" } },
		]);
		expect(t.sessions).toHaveLength(2);
	});

	it("acknowledges and ignores other update types and messages with nothing to say", async () => {
		const t = setup();
		for (const update of [{ update_id: 5, edited_message: { text: "x" } }, { update_id: 6, callback_query: {} }, message({ text: undefined }), message({ text: "   " })]) {
			expect((await t.post(update)).status).toBe(200);
		}
		expect(t.delivered).toEqual([]);
	});

	it("answers 400 for a body that is not JSON, 413 for a huge one, and 500 when the conversation cannot be reached, so Telegram sends it again", async () => {
		expect((await setup().post(null, { "X-Telegram-Bot-Api-Secret-Token": SECRET }, "not json")).status).toBe(400);
		const noId = setup();
		expect((await noId.post({ message: message().message })).status).toBe(400); // no update_id
		expect((await noId.post({ update_id: "1001", message: message().message })).status).toBe(400);
		expect((await noId.post(null, { "X-Telegram-Bot-Api-Secret-Token": SECRET }, "null")).status).toBe(400);
		expect(noId.delivered).toEqual([]);
		expect((await setup().post(null, { "X-Telegram-Bot-Api-Secret-Token": SECRET }, "x".repeat(1_100_000))).status).toBe(413);
		expect((await setup({ failDelivery: true }).post(message())).status).toBe(500);
	});

	it("needs no bearer token (Telegram cannot send one)", async () => {
		const t = setup();
		expect((await t.post(message(), { "X-Telegram-Bot-Api-Secret-Token": SECRET })).status).toBe(200);
		expect(t.delivered).toHaveLength(1);
	});
});

describe("a Telegram retry", () => {
	it("runs once: Pi stores the same update id as one message and one answer", async () => {
		const faux = fauxProvider();
		faux.setResponses([fauxAssistantMessage("answer one"), fauxAssistantMessage("answer two")]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const registry = await irisRegistry({ transportId: () => "telegram", constitutionOverride: async () => undefined, memory: fakeMemory() }, {});
		const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
		const root = await harness.root(ctx, { agent: { model: { provider: model.provider, modelId: model.id } } });

		// What PiHarness.submit(text, { operationId }) does underneath: the operation id is the request id.
		const first = await root.submit({ type: "input", content: "hello", requestId: "1001" }, ctx);
		await first.wait(ctx);
		const again = await root.submit({ type: "input", content: "hello", requestId: "1001" }, ctx);
		await again.wait(ctx);

		const page = await root.entries({}, 100, undefined, ctx);
		expect(page.items.filter((e) => e.kind === "pi.user")).toHaveLength(1);
		expect(page.items.filter((e) => e.kind === "pi.assistant")).toHaveLength(1);
		await harness.close(ctx);
	});
});
