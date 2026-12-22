import { withReplyContext, type TgMessage, type TgUpdate } from "@irisworks/iris-runtime/telegram-format";
import { readCapped } from "../../http/body";
import type { Env } from "../../env";
import { errorResponse } from "../../http/errors";
import { secretMatches } from "../../secrets/secret-matches";
import { attachmentOf } from "./telegram-attachments";
import { callTelegram } from "./telegram-reply";
import { claimFromMessage, isClaimStart, TELEGRAM_OWNER_SETTING } from "./telegram-claim";

export { TELEGRAM_OWNER_SETTING };

/** The webhook's secret, as the claim API (M2.6) stores it: an encrypted row in the workspace's secrets. */
export const TELEGRAM_WEBHOOK_SECRET = "TELEGRAM-WEBHOOK-SECRET";

const NAME_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_UPDATE_BYTES = 1_000_000;

/**
 * The conversation an update belongs to, worked out from the message alone (no lookup):
 * `tg-<chatId>`, `tg-n<abs>` for a negative group id, and `-<topic>` for a forum topic.
 * `undefined` if the result is not a valid object name.
 */
export function conversationName(message: Pick<TgMessage, "chat" | "message_thread_id">): string | undefined {
	const chat = message.chat?.id;
	if (!Number.isSafeInteger(chat)) return undefined;
	const base = chat < 0 ? `tg-n${Math.abs(chat)}` : `tg-${chat}`;
	const name = message.message_thread_id === undefined ? base : `${base}-${message.message_thread_id}`;
	return NAME_RE.test(name) ? name : undefined;
}

/**
 * `POST /telegram/webhook`. Open to the internet, so it proves the sender is Telegram first (the secret header
 * set by `setWebhook`), then hands the message to its conversation and answers 200 at once. The conversation
 * sends the reply itself (M2.7). Only the claimed owner is answered; anyone else is ignored with a 200, silently.
 */
export async function telegramWebhook(request: Request, env: Env, id: string): Promise<Response> {
	if (request.method !== "POST") return errorResponse(405, "method_not_allowed", "use POST", id);
	const workspace = env.IRIS_WORKSPACE.getByName("workspace");

	// An unset secret (nothing registered yet) rejects everything: the path must never be open.
	const expected = await workspace.getSecret(TELEGRAM_WEBHOOK_SECRET);
	const sent = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
	if (!expected || !secretMatches(sent, expected)) return errorResponse(401, "unauthorized", "invalid webhook secret", id);

	const bytes = await readCapped(request, MAX_UPDATE_BYTES);
	if (!bytes) return errorResponse(413, "too_large", "update is too large", id);
	let update: TgUpdate;
	try {
		update = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return errorResponse(400, "bad_request", "body is not JSON", id);
	}

	// The id is the operation id that makes a retry a no-op; without a real one, every message would look like a repeat.
	if (!Number.isInteger(update?.update_id)) return errorResponse(400, "bad_request", "update_id is missing", id);
	const message = update.message;
	const owner = (await workspace.getSetting(TELEGRAM_OWNER_SETTING)) as { userId?: unknown } | undefined;
	const tap = (update as { callback_query?: CallbackQuery }).callback_query;
	if (tap) {
		if (typeof owner?.userId === "number" && tap.from?.id === owner.userId) await answerTap(env, tap, String(update.update_id));
		return ack();
	}
	// Updates we do not answer still get a 200: a non-2xx makes Telegram send the same update again.
	// A "/start <token>" while nobody owns the bot goes to the claim logic first; the claiming message itself is not a turn.
	if (message && typeof owner?.userId !== "number") await claimFromMessage(env, message);
	if (!message || typeof owner?.userId !== "number" || message.from?.id !== owner.userId) return ack();

	const name = conversationName(message);
	const text = (message.text ?? message.caption)?.trim();
	const attachment = attachmentOf(message);
	if (!name || isClaimStart(text) || (!text && !attachment)) return ack();

	// Register the chat (a repeat call only freshens it), so it is listed and DELETE /sessions/:id can wipe it.
	await workspace.createSession({ id: name, transport: "telegram", externalKey: `${message.chat.id}${message.message_thread_id === undefined ? "" : `:${message.message_thread_id}`}` });
	const channel = env.IRIS_CHANNEL.getByName(name);
	// Pi stores the update once per `update_id`, so a Telegram retry is a no-op. A throw gives Telegram a 500, which retries.
	// A file is downloaded by the conversation itself (M2.8), not here; it remembers the update_id so a retry does not store it twice.
	if (text && !attachment && (await channel.respondToApproval(text, message.reply_to_message?.message_id, String(update.update_id)))) {
		return ack();
	}
	if (attachment) {
		const input = { attachment, caption: text ?? "", replyTo: message.reply_to_message };
		await channel.receiveTelegramFile(input, String(update.update_id));
		return ack();
	}
	if (!text) return ack();
	await channel.receiveTelegram(withReplyContext(text, message.reply_to_message), String(update.update_id));
	return ack();
}

interface CallbackQuery {
	id: string;
	from?: { id?: number };
	data?: string;
	message?: Pick<TgMessage, "chat" | "message_thread_id" | "message_id">;
}

/** The owner tapped Approve or Deny: same path as a "yes"/"no" reply to that prompt, then the buttons are removed. */
async function answerTap(env: Env, tap: CallbackQuery, operationId: string): Promise<void> {
	const { message, data } = tap;
	const name = message && conversationName(message);
	if (!name || (data !== "yes" && data !== "no")) return;
	const accepted = await env.IRIS_CHANNEL.getByName(name).respondToApproval(data, message.message_id, operationId);
	const token = env.TELEGRAM_BOT_TOKEN;
	if (!token) return;
	const api = { token, attempts: 1 };
	const text = accepted ? (data === "yes" ? "Approved" : "Denied") : "This request is no longer waiting";
	await callTelegram(api, "answerCallbackQuery", { callback_query_id: tap.id, text });
	await callTelegram(api, "editMessageReplyMarkup", { chat_id: message.chat.id, message_id: message.message_id });
}

const ack = () => new Response("ok");
