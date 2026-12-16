import { Buffer } from "node:buffer";
import pkg from "../package.json";
import type { Env } from "./env";
import { errorResponse } from "./errors";
import { getLatestVersion } from "./npm-registry";
import { callTelegram } from "./telegram-api";
import { TELEGRAM_OWNER_SETTING } from "./telegram-claim";
import { TELEGRAM_WEBHOOK_SECRET } from "./telegram";

const BOT_SETTING = "telegram_bot";
const WEBHOOK_URL_SETTING = "telegram_webhook_url";
const MODEL_KEY_SECRET = "IRIS_MODEL_API_KEY";

const workspace = (env: Env) => env.IRIS_WORKSPACE.getByName("workspace");

/**
 * `POST /telegram/claim`: registers the webhook (idempotent) and returns a single-use link that makes the
 * first chat to open it the owner. `DELETE /telegram/claim`: unclaims the bot.
 */
export async function telegramClaim(request: Request, env: Env, id: string): Promise<Response> {
	const ws = workspace(env);
	if (request.method === "DELETE") {
		await ws.resetTelegramClaim();
		return Response.json({ owner: "unclaimed" });
	}
	if (request.method !== "POST") return errorResponse(405, "method_not_allowed", "use POST or DELETE", id);
	const botToken = env.TELEGRAM_BOT_TOKEN;
	if (!botToken) return errorResponse(409, "not_configured", "TELEGRAM_BOT_TOKEN is not set", id);

	try {
		// Not a second getMe round trip to tell which bot this is: a token is "<bot id>:<secret>". The name is asked once per bot.
		const botId = botToken.split(":")[0];
		let bot = (await ws.getSetting(BOT_SETTING)) as { botId: string; username: string } | undefined;
		if (bot?.botId !== botId) {
			// A swapped TELEGRAM_BOT_TOKEN is a different bot: the old owner means nothing to it.
			if (bot) await ws.resetTelegramClaim();
			bot = { botId, username: (await callTelegram<{ username: string }>(botToken, "getMe")).username };
			await ws.setSetting(BOT_SETTING, bot);
		}
		// Before the webhook is touched: a claimed bot is left alone. beginTelegramClaim below is the atomic guard.
		const alreadyClaimed = () => errorResponse(409, "already_claimed", "the bot is already claimed; DELETE /telegram/claim to reset it", id);
		if (await ws.getSetting(TELEGRAM_OWNER_SETTING)) return alreadyClaimed();

		// Re-registering keeps the same secret, so an update already in flight is still accepted.
		let secret: string | undefined = await ws.getSecret(TELEGRAM_WEBHOOK_SECRET);
		if (!secret) {
			secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url") as string; // 43 chars of A-Za-z0-9_-
			await ws.setSecret(TELEGRAM_WEBHOOK_SECRET, secret);
		}
		const url = `${new URL(request.url).origin}/telegram/webhook`;
		await callTelegram(botToken, "setWebhook", { url, secret_token: secret, allowed_updates: ["message"] });
		await ws.setSetting(WEBHOOK_URL_SETTING, url);

		const token = await ws.beginTelegramClaim();
		if (!token) return alreadyClaimed();
		return Response.json({ link: `https://t.me/${bot.username}?start=${token}` });
	} catch (error) {
		return errorResponse(502, "telegram_error", error instanceof Error ? error.message : "Telegram call failed", id);
	}
}

/** `GET /setup/status`: what is configured and what is still missing. */
export async function setupStatus(request: Request, env: Env, id: string): Promise<Response> {
	if (request.method !== "GET") return errorResponse(405, "method_not_allowed", "use GET", id);
	const ws = workspace(env);
	const provider = env.IRIS_MODEL_PROVIDER ?? null;
	// shortcut: the model wiring (M1.9) does not read the key yet; this mirrors the settings it will use. workers-ai needs no key.
	const keySource = env.IRIS_MODEL_API_KEY || provider === "workers-ai" ? "env" : (await ws.hasSecret(MODEL_KEY_SECRET)) ? "api" : "missing";
	const [owner, webhook, secrets, latestVersion] = await Promise.all([
		ws.getSetting(TELEGRAM_OWNER_SETTING),
		ws.getSetting(WEBHOOK_URL_SETTING),
		ws.listSecrets(),
		getLatestVersion(ws),
	]);
	return Response.json({
		version: pkg.version,
		latestVersion,
		model: { provider, keySource },
		telegram: { tokenSet: Boolean(env.TELEGRAM_BOT_TOKEN), webhookSet: Boolean(webhook), owner: owner ? "claimed" : "unclaimed" },
		secrets: { undecryptable: secrets.filter((secret) => !secret.decryptable).length },
	});
}
