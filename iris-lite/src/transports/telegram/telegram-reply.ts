import { redactKnownSecrets } from "@irisworks/iris-runtime/redact";
import { TG_MAX_CHARS, toTelegramHtmlChunks } from "@irisworks/iris-runtime/telegram-format";
import { stripModelArtifacts } from "../../agent/model-artifacts";

/** A reply longer than this many Telegram messages is cut: the model should not flood a chat. */
const MAX_CHUNKS = 8;
const MAX_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 500;
const MAX_WAIT_MS = 30_000;

export interface ChatTarget {
	chatId: number;
	threadId?: number;
}

/** The inverse of `conversationName` (telegram.ts): `tg-<chat>`, `tg-n<abs>` (negative id), `-<topic>` suffix. */
export function chatTarget(name: string | undefined): ChatTarget | undefined {
	const m = /^tg-(n?)(\d+)(?:-(\d+))?$/.exec(name ?? "");
	if (!m) return undefined;
	return { chatId: (m[1] ? -1 : 1) * Number(m[2]), ...(m[3] === undefined ? {} : { threadId: Number(m[3]) }) };
}

/** The command in a message, if it is one of ours: `/reset`, `/stop@my_bot` (group form) or `/compact`. */
export function commandOf(text: string): "reset" | "stop" | "compact" | undefined {
	const m = /^\/(reset|stop|compact)(?:@\w+)?(?:\s|$)/i.exec(text.trim());
	return m?.[1].toLowerCase() as "reset" | "stop" | "compact" | undefined;
}

/** The text parts of a pi-ai assistant message, joined. Empty for a tool-calling message with no text. */
export function answerText(messages: readonly unknown[] | undefined): string {
	const text = (messages ?? [])
		.flatMap((m: any) => (m?.role === "assistant" && Array.isArray(m.content) ? m.content : []))
		.filter((part: any) => part?.type === "text" && typeof part.text === "string")
		.map((part: any) => part.text as string)
		.join("");
	return stripModelArtifacts(text).trim();
}

/** Sent when the model's final message has no text (a tool call it never followed up, or a cut-off reasoning turn), so the chat is never left silent. */
export const EMPTY_ANSWER_REPLY = "I could not finish that. Please try again.";

/** Appended when the model's final message has real text but was cut off by its own output-token limit (IRIS-326), so the reader knows it's not the whole answer. */
export const TRUNCATED_ANSWER_SUFFIX = "\n\n[cut short - reached the output limit]";

/**
 * Sent when a turn fails outright (a missing/bad model key, an unrecognized model, a provider rejection) so
 * the chat is never left silently stuck (IRIS-329). Generic on purpose - the real reason is for the owner's
 * logs, never the chat, since it can include a raw provider message.
 */
export const MODEL_ERROR_REPLY = "I couldn't get an answer from the model. Please try again; if it keeps happening, ask the owner to check the Worker logs.";

function describeAssistant(m: any): string {
	const parts = (Array.isArray(m.content) ? m.content : []).map((part: any) => String(part?.type)).join("+") || "none";
	const error = typeof m.errorMessage === "string" ? ` error=${redactKnownSecrets(m.errorMessage).slice(0, 200)}` : "";
	return `stopReason=${String(m.stopReason)} parts=${parts}${error}`;
}

/**
 * What to send for an answer: its text (with a short notice appended if the model's own output limit cut it off
 * mid-answer, IRIS-326), or the fallback notice when there is no text at all. `logReason` is set whenever either of
 * those happens, for the Worker log: each assistant message's stop reason, part types and error message, never the
 * text. An answer the owner stopped (`/stop`) sends nothing: that is not a failure to report.
 */
export function replyFor(messages: readonly unknown[] | undefined): { text: string; logReason?: string } {
	const assistant = (messages ?? []).filter((m: any) => m?.role === "assistant") as any[];
	const text = answerText(messages);
	if (text) {
		const last = assistant[assistant.length - 1];
		if (last?.stopReason === "length") return { text: `${text}${TRUNCATED_ANSWER_SUFFIX}`, logReason: describeAssistant(last) };
		return { text };
	}
	const logReason = assistant.length ? assistant.map(describeAssistant).join("; ") : "no assistant message";
	const stopped = assistant.length > 0 && assistant.every((m: any) => m.stopReason === "aborted");
	return { text: stopped ? "" : EMPTY_ANSWER_REPLY, logReason };
}

/** The reply hook's whole job: log why an answer was empty or cut short, then send what `replyFor` chose. */
export async function deliverAnswer(replies: TelegramReplies | undefined, entryId: number, messages: readonly unknown[], warn: (line: string) => void): Promise<void> {
	const { text, logReason } = replyFor(messages);
	if (logReason) warn(`telegram answer ${entryId} had no text or was cut short (${logReason})`);
	await replies?.deliver(entryId, text);
}

export interface TelegramApiOptions {
	token: string;
	fetch?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	/** Tries per call (default 5); 1 for a call not worth waiting for. */
	attempts?: number;
}

/**
 * One Bot API call. Retries 429 (waiting what Telegram asks) and 5xx or a network error, with backoff; any other
 * error is permanent. Never throws: a Telegram problem must not fail the agent run. Returns whether it was sent.
 */
export async function callTelegram(options: TelegramApiOptions, method: string, body: Record<string, unknown>): Promise<boolean> {
	const { token, fetch: doFetch = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), attempts = MAX_ATTEMPTS } = options;
	for (let attempt = 1; ; attempt++) {
		let wait = Math.min(BACKOFF_BASE_MS * 2 ** (attempt - 1), MAX_WAIT_MS);
		let retryable = true;
		try {
			const res = await doFetch(`https://api.telegram.org/bot${token}/${method}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			if (res.ok) return true;
			const detail = await res.text().catch(() => "");
			if (res.status === 429) {
				let after: unknown;
				try {
					after = JSON.parse(detail)?.parameters?.retry_after;
				} catch {} // not JSON (a proxy's error page): keep the backoff
				if (typeof after === "number" && after > 0) wait = Math.min(after * 1000, MAX_WAIT_MS);
			} else if (res.status < 500) {
				retryable = false;
			}
			if (!retryable || attempt >= attempts) {
				// The URL holds the bot token: log the method, never the URL.
				console.error(`telegram ${method} failed (${res.status}, try ${attempt})`, detail.slice(0, 300));
				return false;
			}
		} catch (error) {
			if (attempt >= attempts) {
				console.error(`telegram ${method} failed after ${attempt} tries`, error instanceof Error ? error.message : error);
				return false;
			}
		}
		await sleep(wait);
	}
}

/** Tapped instead of typing; `callback_data` is what `approvalDecision` reads. Needs `callback_query` in the webhook's allowed_updates. */
const APPROVAL_BUTTONS = { inline_keyboard: [[{ text: "✅ Approve", callback_data: "yes" }, { text: "❌ Deny", callback_data: "no" }]] };

export interface ReplyStore {
	get(): number | undefined;
	set(entryId: number): void;
}

/**
 * Sends a conversation's answers. At-least-once: the id of the last delivered answer is stored only after every
 * chunk went out, so an answer interrupted midway is sent again (a rare duplicate) and one already delivered is not.
 */
export class TelegramReplies {
	constructor(
		private readonly api: TelegramApiOptions,
		private readonly target: ChatTarget,
		private readonly store: ReplyStore,
	) {}

	#to(): Record<string, unknown> {
		return { chat_id: this.target.chatId, ...(this.target.threadId === undefined ? {} : { message_thread_id: this.target.threadId }) };
	}

	/** Best effort: Telegram shows "typing…" for about 5 seconds. */
	typing(): Promise<boolean> {
		return callTelegram({ ...this.api, attempts: 1 }, "sendChatAction", { ...this.#to(), action: "typing" });
	}

	/** A short plain-text notice (command acknowledgements). */
	notice(text: string): Promise<boolean> {
		return callTelegram(this.api, "sendMessage", { ...this.#to(), text: redactKnownSecrets(text) });
	}

	/** Sends an approval prompt and returns its Telegram message id so only a direct reply can approve it. */
	async approval(text: string, html = false): Promise<number> {
		const response = await (this.api.fetch ?? fetch)(`https://api.telegram.org/bot${this.api.token}/sendMessage`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...this.#to(), text: redactKnownSecrets(text), ...(html ? { parse_mode: "HTML" } : {}), reply_markup: APPROVAL_BUTTONS }),
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) throw new Error("Telegram rejected the approval request.");
		const payload: unknown = await response.json();
		const result = typeof payload === "object" && payload !== null ? Reflect.get(payload, "result") : undefined;
		const messageId = typeof result === "object" && result !== null ? Reflect.get(result, "message_id") : undefined;
		if (
			typeof payload !== "object" ||
			payload === null ||
			Reflect.get(payload, "ok") !== true ||
			typeof messageId !== "number" ||
			!Number.isSafeInteger(messageId)
		) {
			throw new Error("Telegram rejected the approval request.");
		}
		return messageId;
	}

	/** Sends the answer in order, then records `entryId` (ids grow). Nothing is sent if that entry, or a later one, was delivered. */
	async deliver(entryId: number, text: string): Promise<void> {
		if (!text || (this.store.get() ?? -1) >= entryId) return;
		// Redact before formatting, so a secret cannot be split across chunks or hidden by markup.
		for (const chunk of toTelegramHtmlChunks(redactKnownSecrets(text), TG_MAX_CHARS, MAX_CHUNKS)) {
			// A permanent failure of one chunk ends the answer: later chunks without it would read wrong, and the marker stays behind.
			if (!(await callTelegram(this.api, "sendMessage", { ...this.#to(), text: chunk, parse_mode: "HTML" }))) return;
		}
		this.store.set(entryId);
	}
}

export type Command = NonNullable<ReturnType<typeof commandOf>>;

const ACK: Record<Command, string> = { reset: "Started a new conversation.", stop: "Stopped.", compact: "Compacting the conversation." };

/** Runs a command and says so in the chat. The acknowledgement is best effort and never fails the command. */
export async function runCommand(
	command: Command,
	ops: Record<Command, () => Promise<unknown>>,
	notice: ((text: string) => Promise<unknown>) | undefined,
): Promise<void> {
	await ops[command]();
	await notice?.(ACK[command]);
}
