import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../../src/env";
import worker from "../../../src/router";
import { TELEGRAM_CLAIM_SETTING, TELEGRAM_OWNER_SETTING, TelegramClaim } from "../../../src/transports/telegram/telegram-claim";
import { TELEGRAM_WEBHOOK_SECRET } from "../../../src/transports/telegram/telegram";
import { MODEL_API_KEY_SECRET, MODEL_BASE_URL_SETTING, MODEL_PROVIDER_SETTING, MODEL_SETTING } from "../../../src/models/live-models";

afterEach(() => vi.unstubAllGlobals());

/** A workspace over plain maps, running the real claim logic (the Durable Object only forwards to it). */
function setup(env: Partial<Env> = {}, options: { undecryptable?: number } = {}) {
	const settings = new Map<string, unknown>();
	const secrets = new Map<string, string>();
	const secretOptions = new Map<string, Record<string, unknown>>();
	const claim = new TelegramClaim({ get: (k) => settings.get(k), set: (k, v) => void settings.set(k, structuredClone(v)), delete: (k) => void settings.delete(k) });
	const workspace = {
		getSetting: async (k: string) => settings.get(k),
		setSetting: async (k: string, v: unknown) => void settings.set(k, v),
		getSecret: async (k: string) => secrets.get(k),
		setSecret: async (k: string, v: string, options?: Record<string, unknown>) => {
			secrets.set(k, v);
			if (options) secretOptions.set(k, options);
		},
		hasSecret: async (k: string) => secrets.has(k),
		listSecrets: async () => [{ name: "a", decryptable: true }, ...Array.from({ length: options.undecryptable ?? 0 }, () => ({ name: "b", decryptable: false }))],
		beginTelegramClaim: async () => claim.begin(),
		claimTelegram: async (t: string, o: never) => claim.claim(t, o),
		resetTelegramClaim: async () => claim.reset(),
	};
	const calls: { method: string; body: Record<string, unknown> }[] = [];
	vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
		const method = url.split("/").pop()!;
		calls.push({ method, body: JSON.parse(init.body) });
		return Response.json(method === "getMe" ? { ok: true, result: { username: "iris_bot" } } : { ok: true, result: true });
	});
	const full = { IRIS_API_TOKEN: "s3cret", TELEGRAM_BOT_TOKEN: "123:abc", IRIS_WORKSPACE: { getByName: () => workspace }, ...env } as unknown as Env;
	const api = (path: string, method = "POST") => worker.fetch(new Request(`https://iris.example.com${path}`, { method, headers: { Authorization: "Bearer s3cret" } }), full);
	const hook = (chatId: number, text: string, type = "private") =>
		worker.fetch(
			new Request("https://iris.example.com/telegram/webhook", {
				method: "POST",
				headers: { "X-Telegram-Bot-Api-Secret-Token": secrets.get(TELEGRAM_WEBHOOK_SECRET) ?? "none" },
				body: JSON.stringify({ update_id: 1, message: { message_id: 1, date: 1, chat: { id: chatId, type }, from: { id: chatId, username: `u${chatId}` }, text } }),
			}),
			full,
		);
	return { api, hook, settings, secrets, secretOptions, calls, env: full };
}

const tokenOf = async (response: Response) => new URL(((await response.json()) as { link: string }).link).searchParams.get("start")!;

describe("POST /telegram/claim", () => {
	it("registers the webhook once with a valid secret and returns a deep link", async () => {
		const t = setup();
		const response = await t.api("/telegram/claim");
		expect(response.status).toBe(200);
		const link = ((await response.json()) as { link: string }).link;
		expect(link).toMatch(/^https:\/\/t\.me\/iris_bot\?start=[0-9a-f]{64}$/);
		const secret = t.secrets.get(TELEGRAM_WEBHOOK_SECRET)!;
		expect(secret).toMatch(/^[A-Za-z0-9_-]{1,256}$/);
		expect(t.calls.find((c) => c.method === "setWebhook")?.body).toEqual({ url: "https://iris.example.com/telegram/webhook", secret_token: secret, allowed_updates: ["message", "callback_query"] });
		// IRIS-328: stored proxyOnly - nothing outside the Worker's own webhook check ever needs
		// to read it, so the owner's GET /secrets/:name must never return it either.
		expect(t.secretOptions.get(TELEGRAM_WEBHOOK_SECRET)).toMatchObject({ proxyOnly: true });
	});

	it("is idempotent: asks getMe once, keeps the secret, issues a fresh token", async () => {
		const t = setup();
		const first = await tokenOf(await t.api("/telegram/claim"));
		const secret = t.secrets.get(TELEGRAM_WEBHOOK_SECRET);
		const second = await tokenOf(await t.api("/telegram/claim"));
		expect(t.calls.filter((c) => c.method === "getMe")).toHaveLength(1);
		expect(t.calls.filter((c) => c.method === "setWebhook")).toHaveLength(2);
		expect(t.secrets.get(TELEGRAM_WEBHOOK_SECRET)).toBe(secret);
		expect(second).not.toBe(first);
		expect((await t.hook(7, `/start ${first}`)).status).toBe(200); // the older token was replaced
		expect(t.settings.get(TELEGRAM_OWNER_SETTING)).toBeUndefined();
	});

	it("stores only the token's SHA-256 and an expiry", async () => {
		const t = setup();
		const token = await tokenOf(await t.api("/telegram/claim"));
		const state = t.settings.get(TELEGRAM_CLAIM_SETTING) as { pendingToken: string; tokenExpiresAt: string };
		expect(state.pendingToken).toMatch(/^[0-9a-f]{64}$/);
		expect(state.pendingToken).not.toBe(token);
		expect(JSON.stringify([...t.settings])).not.toContain(token);
		expect(new Date(state.tokenExpiresAt).getTime() - Date.now()).toBeGreaterThan(9 * 60_000);
	});

	it("needs a bot token, reports a Telegram failure as 502, and refuses once claimed", async () => {
		expect((await setup({ TELEGRAM_BOT_TOKEN: undefined }).api("/telegram/claim")).status).toBe(409);
		const t = setup();
		vi.stubGlobal("fetch", async () => Response.json({ ok: false, description: "Unauthorized" }, { status: 401 }));
		const failed = await t.api("/telegram/claim");
		expect(failed.status).toBe(502);
		expect(JSON.stringify(await failed.json())).toContain("Unauthorized");
		expect((await t.api("/telegram/claim", "GET")).status).toBe(405);
	});

	it("needs the bearer token", async () => {
		const t = setup();
		const response = await worker.fetch(new Request("https://iris.example.com/telegram/claim", { method: "POST" }), { IRIS_API_TOKEN: "s3cret" } as Env);
		expect(response.status).toBe(401);
		expect(t.calls).toEqual([]);
	});
});

describe("claiming through the webhook", () => {
	it("makes the first chat with a valid token the owner, burns it and confirms only to the owner", async () => {
		const t = setup();
		const token = await tokenOf(await t.api("/telegram/claim"));
		t.calls.length = 0;

		expect((await t.hook(7, `/start ${token}`)).status).toBe(200);
		expect(t.settings.get(TELEGRAM_OWNER_SETTING)).toEqual({ userId: 7, chatId: 7, username: "u7" });
		expect(t.calls).toEqual([{ method: "sendMessage", body: expect.objectContaining({ chat_id: 7 }) }]);

		await t.hook(8, `/start ${token}`); // a second chat with the used token
		expect(t.settings.get(TELEGRAM_OWNER_SETTING)).toMatchObject({ userId: 7 });
		expect(t.calls).toHaveLength(1);
		t.calls.length = 0;
		expect((await t.api("/telegram/claim")).status).toBe(409); // already claimed, and Telegram is not touched
		expect(t.calls).toEqual([]);
	});

	it("stays silent for a wrong token, a group chat or plain text", async () => {
		const t = setup();
		const token = await tokenOf(await t.api("/telegram/claim"));
		t.calls.length = 0;
		for (const [chat, text, type] of [[7, "/start nope", "private"], [7, "hello", "private"], [-9, `/start ${token}`, "group"]] as const) {
			expect((await t.hook(chat, text, type)).status).toBe(200);
		}
		expect(t.settings.get(TELEGRAM_OWNER_SETTING)).toBeUndefined();
		expect(t.calls).toEqual([]);
	});

	it("refuses an expired token", async () => {
		vi.useFakeTimers();
		try {
			const t = setup();
			const token = await tokenOf(await t.api("/telegram/claim"));
			vi.advanceTimersByTime(10 * 60_000 + 1000);
			await t.hook(7, `/start ${token}`);
			expect(t.settings.get(TELEGRAM_OWNER_SETTING)).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("DELETE unclaims, and a new link can claim again", async () => {
		const t = setup();
		await t.hook(7, `/start ${await tokenOf(await t.api("/telegram/claim"))}`);
		expect(await (await t.api("/telegram/claim", "DELETE")).json()).toEqual({ owner: "unclaimed" });
		expect(t.settings.get(TELEGRAM_OWNER_SETTING)).toBeUndefined();
		await t.hook(8, `/start ${await tokenOf(await t.api("/telegram/claim"))}`);
		expect(t.settings.get(TELEGRAM_OWNER_SETTING)).toMatchObject({ userId: 8 });
	});
});

describe("a swapped bot token", () => {
	it("forgets the old owner and links to the new bot", async () => {
		const t = setup();
		await t.hook(7, `/start ${await tokenOf(await t.api("/telegram/claim"))}`);
		t.env.TELEGRAM_BOT_TOKEN = "456:def";
		vi.stubGlobal("fetch", async (url: string) => Response.json({ ok: true, result: url.endsWith("getMe") ? { username: "other_bot" } : true }));
		const link = ((await (await t.api("/telegram/claim")).json()) as { link: string }).link;
		expect(link).toMatch(/^https:\/\/t\.me\/other_bot\?start=/);
		expect(t.settings.get(TELEGRAM_OWNER_SETTING)).toBeUndefined();
	});
});

describe("GET /setup/status", () => {
	it("lists what is missing, then what is set", async () => {
		const t = setup({ IRIS_MODEL_PROVIDER: "openai" }, { undecryptable: 2 });
		const status = async () => (await t.api("/setup/status", "GET")).json();
		expect(await status()).toEqual({
			version: "0.1.0",
			latestVersion: null,
			model: { provider: "openai", keySource: "missing" },
			telegram: { tokenSet: true, webhookSet: false, owner: "unclaimed" },
			secrets: { undecryptable: 2 },
		});
		await t.hook(7, `/start ${await tokenOf(await t.api("/telegram/claim"))}`);
		t.secrets.set(MODEL_API_KEY_SECRET, "k");
		expect(await status()).toMatchObject({ model: { keySource: "api" }, telegram: { webhookSet: true, owner: "claimed" } });
		expect(await setup({ IRIS_MODEL_API_KEY: "k" }).api("/setup/status", "GET").then((r) => r.json())).toMatchObject({ model: { keySource: "env" } });
		t.settings.set(MODEL_PROVIDER_SETTING, "azure-foundry");
		t.settings.set(MODEL_SETTING, "deployment");
		t.settings.set(MODEL_BASE_URL_SETTING, "https://account.cognitiveservices.azure.com/openai/v1");
		expect(await status()).toMatchObject({ model: { provider: "azure-foundry", keySource: "api" } });
	});
});
