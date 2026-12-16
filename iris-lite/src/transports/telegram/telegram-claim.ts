import { createHash } from "node:crypto";
import type { TgMessage } from "@irisworks/iris-runtime/telegram-format";
import { TelegramClaimCore } from "@irisworks/iris-runtime/telegram-claim-core";
import type { Env } from "../../env";
import { callTelegram } from "./telegram-api";

/** Who owns the bot, as the claim API stores it in the workspace's settings: `{ userId, chatId, username? }`. */
export const TELEGRAM_OWNER_SETTING = "telegram_owner";
/** Core's claim state (`TelegramClaimCore`'s JSON), kept in the workspace's settings. */
export const TELEGRAM_CLAIM_SETTING = "telegram_claim";

export interface TelegramOwner {
	userId: number;
	chatId: number;
	username?: string;
}

/** The workspace's settings, synchronous so a claim is atomic inside the Durable Object. */
export interface SettingsLike {
	get(key: string): unknown;
	set(key: string, value: unknown): void;
	delete(key: string): void;
}

const sha256 = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * The claim state machine from core (`TelegramClaimCore`) over the workspace's settings instead of `fs`.
 * Only the SHA-256 of the pending token is stored: core generates the raw token and holds it in memory, and
 * the storage adapter hashes it on the way to disk. A presented token is hashed before the compare.
 */
export class TelegramClaim {
	constructor(private readonly settings: SettingsLike) {}

	/** `hashPending`: the write holds a raw token (right after `generateToken()`), so store its hash instead. */
	#core(hashPending = false): TelegramClaimCore {
		return new TelegramClaimCore({
			read: () => {
				const state = this.settings.get(TELEGRAM_CLAIM_SETTING);
				return state === undefined ? null : JSON.stringify(state);
			},
			write: (json) => {
				const state = JSON.parse(json) as { pendingToken: string | null };
				this.settings.set(TELEGRAM_CLAIM_SETTING, hashPending && state.pendingToken ? { ...state, pendingToken: sha256(state.pendingToken) } : state);
			},
		});
	}

	/** A new single-use token (valid 10 minutes, replacing any earlier one), or `undefined` if the bot is already claimed. */
	begin(): string | undefined {
		const core = this.#core(true);
		return core.isClaimed() ? undefined : core.generateToken();
	}

	/** `true` for the first chat to present a valid, unused, unexpired token: it becomes the owner and the token is burned. */
	claim(token: string, owner: TelegramOwner): boolean {
		const core = this.#core();
		if (core.isClaimed() || core.tryClaimWith(owner.chatId, sha256(token)) !== "claimed") return false;
		this.settings.set(TELEGRAM_OWNER_SETTING, owner);
		return true;
	}

	/** Unclaims the bot and drops any pending token. */
	reset(): void {
		this.#core().reset();
		this.settings.delete(TELEGRAM_OWNER_SETTING);
	}
}

const START_RE = /^\/start(?:@\w+)?\s+([\w-]{1,128})\s*$/;

/** A `/start <token>` message: never an agent turn, even if Telegram redelivers the claiming update after the claim. */
export const isClaimStart = (text: string | undefined) => START_RE.test(text ?? "");

/**
 * The claim step of the webhook: a `/start <token>` from a private chat claims the bot if the token is good.
 * Anything else does nothing and says nothing, so a stranger learns nothing. Only the new owner gets a reply.
 * Returns whether the bot was claimed.
 */
export async function claimFromMessage(env: Env, message: TgMessage): Promise<boolean> {
	const token = START_RE.exec(message.text ?? "")?.[1];
	if (!token || message.chat.type !== "private" || !message.from) return false;
	const owner: TelegramOwner = { userId: message.from.id, chatId: message.chat.id, ...(message.from.username ? { username: message.from.username } : {}) };
	if (!(await env.IRIS_WORKSPACE.getByName("workspace").claimTelegram(token, owner))) return false;
	if (env.TELEGRAM_BOT_TOKEN) {
		// Claimed already: a failed confirmation must not undo it or make Telegram retry the update.
		await callTelegram(env.TELEGRAM_BOT_TOKEN, "sendMessage", { chat_id: owner.chatId, text: "You are now the owner of this Iris. Send me a message to get started." }).catch((error) =>
			console.error("telegram claim confirmation failed", error instanceof Error ? error.message : error),
		);
	}
	return true;
}
