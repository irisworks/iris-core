import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { basename, join } from "path";
import * as log from "../../engine/log.js";
import { ChannelQueue } from "../../engine/channel-queue.js";
import { callAgentBridge, loadAgentRegistry, parseAgentMention, throttleStatus } from "../../engine/bridge.js";
import { parseVerboseCommand } from "../../engine/dispatch.js";
import { envMs, registerSessionRequest, resolveSessionRequest } from "../../engine/sessions.js";
import { resolveChannelDir, resolveChannelPath, type Attachment } from "../../engine/store.js";
import { TelegramClaimManager } from "./telegram-claim.js";
import {
	TG_MAX_CHARS,
	describeReplyTarget,
	telegramPromptProfile,
	toTelegramHtml,
	toTelegramHtmlChunks,
	withReplyContext,
	type TgUpdate,
} from "./format.js";

// Re-exported so existing importers of telegram.ts keep working.
export { describeReplyTarget, telegramPromptProfile, toTelegramHtml, toTelegramHtmlChunks, withReplyContext };
import type { ChannelState } from "../../engine/index.js";
import {
	identityLogFields,
	type ChannelInfo,
	type ChannelTransport,
	type MessageContext,
	type SessionUserIdentity,
	type TransportEvent,
	type UserInfo,
} from "../../transport/types.js";

// ============================================================================
// Constants
// ============================================================================

const POLL_TIMEOUT = 30;

// ============================================================================
// Public types
// ============================================================================

export interface TelegramEvent {
	type: "message";
	channel: string;
	ts: string;
	user: string;
	text: string;
	chatId: number;
	threadId?: number;
	files?: Array<{ fileId: string; name: string; mimeType?: string }>;
	attachments?: Attachment[];
	identity?: SessionUserIdentity;
}

// Shared transport types — moved to transport/types.ts; re-exported for compat
export type { MessageContext as TelegramContext } from "../../transport/types.js";

export interface IrisTelegramHandler {
	isRunning(channelId: string): boolean;
	handleEvent(event: TelegramEvent, bot: TelegramBot, isEvent?: boolean): Promise<void>;
	/** Fold a user message into the running turn; false when there's none to steer into. */
	steer(event: TelegramEvent): boolean;
	handleStop(channelId: string, bot: TelegramBot): Promise<void>;
	handleCompact(channelId: string, bot: TelegramBot): Promise<void>;
	handleReset(channelId: string, bot: TelegramBot): Promise<void>;
	handleVerboseCommand(channelId: string, bot: TelegramBot, action: "on" | "off" | "status"): Promise<void>;
}

// ============================================================================
// Per-channel queue — shared engine/channel-queue.ts
// (also used by slack.ts and bridge-transport.ts).
// ============================================================================


// ============================================================================
// TelegramBot
// ============================================================================

export class TelegramBot implements ChannelTransport {
	readonly transportId = "telegram";
	readonly promptProfile = telegramPromptProfile;
	readonly stopCommandHint = "send /stop first";
	private token: string;
	private handler: IrisTelegramHandler;
	private workingDir: string;
	private queues = new Map<string, ChannelQueue>();
	private running = false;
	private offset = 0;
	private chatNames = new Map<string, string>();
	readonly claim: TelegramClaimManager;
	// Set once start() resolves getMe(). Used to build the t.me deep link for the claim QR code.
	username: string | null = null;

	constructor(
		handler: IrisTelegramHandler,
		config: { token: string; workingDir: string },
	) {
		this.token = config.token;
		this.claim = new TelegramClaimManager(config.workingDir);
		this.handler = handler;
		this.workingDir = config.workingDir;
	}

	// ==========================================================================
	// Bot API helpers
	// ==========================================================================

	private apiUrl(method: string): string {
		return `https://api.telegram.org/bot${this.token}/${method}`;
	}

	private async call(method: string, body?: Record<string, unknown>): Promise<unknown> {
		const response = await fetch(this.apiUrl(method), {
			method: body ? "POST" : "GET",
			headers: body ? { "Content-Type": "application/json" } : undefined,
			body: body ? JSON.stringify(body) : undefined,
		});
		const json = (await response.json()) as { ok: boolean; result?: unknown; description?: string };
		if (!json.ok) throw new Error(`Telegram API ${method} failed: ${json.description ?? "unknown"}`);
		return json.result;
	}

	// ==========================================================================
	// Channel ID encoding
	// tg-{chatId} for positive IDs (DMs)
	// tg-n{abs(chatId)} for negative IDs (groups/channels)
	// tg-{chatId}-{threadId} for topic threads
	// ==========================================================================

	private encodeChannel(chatId: number, threadId?: number): string {
		const chatStr = chatId < 0 ? `n${Math.abs(chatId)}` : String(chatId);
		return threadId ? `tg-${chatStr}-${threadId}` : `tg-${chatStr}`;
	}

	private decodeChannel(channelId: string): { chatId: number; threadId?: number } {
		const rest = channelId.slice(3); // strip "tg-"
		const dashIdx = rest.lastIndexOf("-");
		// Check if there's a thread suffix (last segment is all digits)
		const hasTwoSegments = dashIdx > 0 && /^\d+$/.test(rest.slice(dashIdx + 1));
		const chatStr = hasTwoSegments ? rest.slice(0, dashIdx) : rest;
		const threadId = hasTwoSegments ? parseInt(rest.slice(dashIdx + 1), 10) : undefined;
		const chatId = chatStr.startsWith("n") ? -parseInt(chatStr.slice(1), 10) : parseInt(chatStr, 10);
		return { chatId, threadId };
	}

	// ==========================================================================
	// Public messaging API (mirrors SlackBot interface)
	// ==========================================================================

	async postMessage(channelId: string, text: string): Promise<string> {
		const { chatId, threadId } = this.decodeChannel(channelId);
		const chunks = toTelegramHtmlChunks(text);
		const result = (await this.call("sendMessage", {
			chat_id: chatId,
			text: chunks[0],
			parse_mode: "HTML",
			...(threadId !== undefined ? { message_thread_id: threadId } : {}),
		})) as { message_id: number };
		for (let i = 1; i < chunks.length; i++) {
			await this.call("sendMessage", {
				chat_id: chatId,
				text: chunks[i],
				parse_mode: "HTML",
				...(threadId !== undefined ? { message_thread_id: threadId } : {}),
			});
		}
		return String(result.message_id);
	}

	async updateMessage(channelId: string, messageId: string, text: string): Promise<void> {
		const { chatId } = this.decodeChannel(channelId);
		const html = toTelegramHtmlChunks(text, TG_MAX_CHARS, 1)[0];
		try {
			await this.call("editMessageText", {
				chat_id: chatId,
				message_id: parseInt(messageId, 10),
				text: html,
				parse_mode: "HTML",
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (!msg.includes("message is not modified")) {
				log.logWarning("[telegram] updateMessage failed", msg);
			}
		}
	}

	// Called when generation is complete — edit thinking indicator with chunk 1,
	// send overflow as new messages below.
	async finalizeMessage(channelId: string, messageId: string, text: string): Promise<void> {
		const { chatId, threadId } = this.decodeChannel(channelId);
		const chunks = toTelegramHtmlChunks(text);

		try {
			await this.call("editMessageText", {
				chat_id: chatId,
				message_id: parseInt(messageId, 10),
				text: chunks[0],
				parse_mode: "HTML",
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (!msg.includes("message is not modified")) {
				log.logWarning("[telegram] finalizeMessage edit failed", msg);
			}
		}

		for (let i = 1; i < chunks.length; i++) {
			await this.call("sendMessage", {
				chat_id: chatId,
				text: chunks[i],
				parse_mode: "HTML",
				...(threadId !== undefined ? { message_thread_id: threadId } : {}),
			});
		}
	}

	async deleteMessage(channelId: string, messageId: string): Promise<void> {
		const { chatId } = this.decodeChannel(channelId);
		try {
			await this.call("deleteMessage", {
				chat_id: chatId,
				message_id: parseInt(messageId, 10),
			});
		} catch (err) {
			log.logWarning("[telegram] deleteMessage failed", err instanceof Error ? err.message : String(err));
		}
	}

	// For Telegram, "posting in thread" is just posting to the same channel/topic.
	async postInThread(channelId: string, _replyToId: string, text: string): Promise<string> {
		return this.postMessage(channelId, text);
	}

	/**
	 * Deterministic `@agentname` bridge shortcut — mirrors web.ts's `?agent=`
	 * handling and slack.ts's equivalent. If `text` opens with a name
	 * registered in agents.json, forward it to that sub-agent's bridge and
	 * post the reply directly, skipping Iris's own LLM turn entirely. Returns
	 * true if handled (caller should return without dispatching further);
	 * false if there was no leading mention or it didn't match a known agent.
	 *
	 * A placeholder goes up immediately and is edited in place with the
	 * sub-agent's progress, then replaced by the reply — the same shape as the
	 * thinking indicator on a local run.
	 */
	private async tryHandleAgentMention(text: string, user: string, channelId: string): Promise<boolean> {
		const registry = loadAgentRegistry(this.workingDir);
		const mention = parseAgentMention(text, registry);
		if (!mention) return false;

		const query = mention.query.trim() || text;
		// A placeholder that can't be posted isn't fatal — the reply just goes out as
		// its own message below, exactly as it did before progress existed.
		let placeholderId: string | undefined;
		try {
			placeholderId = await this.postMessage(channelId, `→ @${mention.name} is working...`);
		} catch (err) {
			log.logWarning(`[bridge] @${mention.name} placeholder failed`, err instanceof Error ? err.message : String(err));
		}
		const settle = async (finalText: string) => {
			if (placeholderId) await this.finalizeMessage(channelId, placeholderId, finalText);
			else await this.postMessage(channelId, finalText);
		};

		const onStatus = throttleStatus((status) => {
			if (!placeholderId) return;
			// updateMessage already swallows Telegram's "message is not modified".
			void this.updateMessage(channelId, placeholderId, `→ @${mention.name}: ${status}`);
		});
		let finalText: string;
		try {
			finalText = await callAgentBridge(mention.entry.bridge_url, query, user, {
				conversationKey: channelId,
				onStatus,
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			log.logWarning(`[bridge] @${mention.name} request failed`, msg);
			finalText = `⚠️ Couldn't reach @${mention.name}: ${msg}`;
		} finally {
			// Before settling: a queued status edit would otherwise land after the
			// reply and overwrite it with a stale progress line.
			onStatus.cancel();
		}
		await settle(finalText);
		return true;
	}

	async uploadFile(channelId: string, filePath: string, title?: string): Promise<void> {
		const { chatId, threadId } = this.decodeChannel(channelId);
		const fileName = title ?? basename(filePath);
		const fileBuffer = readFileSync(filePath);
		const blob = new Blob([fileBuffer]);
		const formData = new FormData();
		formData.append("chat_id", String(chatId));
		if (threadId !== undefined) formData.append("message_thread_id", String(threadId));
		formData.append("document", blob, fileName);
		const response = await fetch(this.apiUrl("sendDocument"), { method: "POST", body: formData });
		const json = (await response.json()) as { ok: boolean; description?: string };
		if (!json.ok) log.logWarning("[telegram] uploadFile failed", json.description ?? "unknown");
	}

	// ==========================================================================
	// File download
	// ==========================================================================

	async downloadFile(fileId: string, channelId: string, fileName: string, messageId: string): Promise<Attachment | null> {
		try {
			const fileInfo = (await this.call("getFile", { file_id: fileId })) as { file_path?: string };
			if (!fileInfo.file_path) return null;

			const url = `https://api.telegram.org/file/bot${this.token}/${fileInfo.file_path}`;
			const response = await fetch(url);
			if (!response.ok) return null;

			const dir = join(resolveChannelDir(this.workingDir, channelId), "attachments");
			if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

			// Use message_id as prefix so attachments are directly linked to their message
			const localFileName = `msg${messageId}_${fileName}`;
			const localRelPath = `${resolveChannelPath(channelId)}/attachments/${localFileName}`;
			const absPath = join(this.workingDir, localRelPath);

			const buffer = await response.arrayBuffer();
			writeFileSync(absPath, Buffer.from(buffer));

			return { original: fileName, local: localRelPath };
		} catch (err) {
			log.logWarning("[telegram] downloadFile failed", err instanceof Error ? err.message : String(err));
			return null;
		}
	}

	// ==========================================================================
	// Logging (mirrors SlackBot)
	// ==========================================================================

	logToFile(channelId: string, entry: object): void {
		const dir = resolveChannelDir(this.workingDir, channelId);
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		appendFileSync(join(dir, "log.jsonl"), `${JSON.stringify(entry)}\n`);
	}

	logBotResponse(channelId: string, text: string, messageId: string): void {
		this.logToFile(channelId, {
			date: new Date().toISOString(),
			ts: messageId,
			user: "bot",
			text,
			attachments: [],
			isBot: true,
		});
	}

	// ==========================================================================
	// Context helpers (mirrors SlackBot getUser/getChannel)
	// ==========================================================================

	getChatName(channelId: string): string | undefined {
		return this.chatNames.get(channelId);
	}

	getAllChats(): Array<{ id: string; name: string }> {
		return Array.from(this.chatNames.entries()).map(([id, name]) => ({ id, name }));
	}

	// ==========================================================================
	// ChannelTransport surface
	// ==========================================================================

	ownsChannel(channelId: string): boolean {
		return channelId.startsWith("tg-");
	}

	getChannels(): ChannelInfo[] {
		return this.getAllChats();
	}

	getUsers(): UserInfo[] {
		return [];
	}

	createContext(event: TransportEvent, state: ChannelState): MessageContext {
		return createTelegramContext(event as TelegramEvent, this, state);
	}

	// ==========================================================================
	// Session injection (required by api.ts SessionInjector interface)
	// ==========================================================================

	async injectSessionMessage(
		sessionId: string,
		user: string,
		text: string,
		attachments: Array<{ local: string }> = [],
		identity?: SessionUserIdentity,
	): Promise<string> {
		const channelId = `SESSION-${sessionId}`;
		const queue = this.getQueue(channelId);

		if (queue.isFull()) throw new Error("Session message queue is full");

		const ts = String(Date.now());
		// `original` is the on-disk name: the API caller uploaded the file itself,
		// so there is no separate uploader-supplied filename to preserve.
		const logged = attachments.map((a) => ({ original: basename(a.local), local: a.local }));
		this.logToFile(channelId, {
			date: new Date().toISOString(),
			ts,
			user,
			...identityLogFields(identity),
			text,
			attachments: logged,
			isBot: false,
		});

		const responsePromise = registerSessionRequest(sessionId, envMs("IRIS_SESSION_TIMEOUT_MS", 600_000));
		const event: TelegramEvent = {
			type: "message",
			channel: channelId,
			ts,
			user,
			text,
			chatId: 0,
			attachments: logged,
			identity,
		};
		queue.enqueue(() => this.handler.handleEvent(event, this));
		return responsePromise;
	}

	resetSessionContext(_sessionId: string): void {
		// File-based reset handled in api.ts; in-memory state reloads clean on next message.
	}

	// ==========================================================================
	// Events watcher integration
	// ==========================================================================

	enqueueEvent(event: TelegramEvent): boolean {
		const queue = this.getQueue(event.channel);
		if (queue.isFull()) {
			log.logWarning(`[telegram] Event queue full for ${event.channel}`);
			return false;
		}
		log.logInfo(`[telegram] Enqueueing event for ${event.channel}: ${event.text.substring(0, 50)}`);
		queue.enqueue(() => this.handler.handleEvent(event, this, true));
		return true;
	}

	// ==========================================================================
	// Lifecycle
	// ==========================================================================

	async start(): Promise<void> {
		this.running = true;

		let me: { id: number; username?: string; first_name?: string };
		try {
			me = (await this.call("getMe")) as typeof me;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			// Most common cause: TELEGRAM_BOT_TOKEN in /iris/.env is invalid/revoked, or
			// there's no network path to api.telegram.org. Fail loudly with a pointer to
			// the fix rather than letting a bare fetch error bubble up.
			throw new Error(
				`[telegram] Could not connect to Telegram (check TELEGRAM_BOT_TOKEN in /iris/.env): ${msg}`,
			);
		}

		// If the token now points at a different bot than last time, the persisted claim
		// (if any) belongs to that old bot and is meaningless here — clear it automatically.
		if (this.claim.syncBotIdentity(me.id)) {
			log.logInfo(
				`[telegram] Bot token changed since last run (now bot id ${me.id}) — previous claim cleared, this bot is unclaimed.`,
			);
		}

		this.username = me.username ?? null;
		log.logInfo(`[telegram] Connected as @${me.username ?? me.first_name ?? "unknown"}`);
		log.logConnected();
		void this.poll();
	}

	stop(): void {
		this.running = false;
	}

	// ==========================================================================
	// Private — queue
	// ==========================================================================

	private getQueue(channelId: string): ChannelQueue {
		let queue = this.queues.get(channelId);
		if (!queue) {
			queue = new ChannelQueue();
			this.queues.set(channelId, queue);
		}
		return queue;
	}

	// ==========================================================================
	// Private — long poll loop
	// ==========================================================================

	private async poll(): Promise<void> {
		while (this.running) {
			try {
				const updates = (await this.call("getUpdates", {
					offset: this.offset,
					timeout: POLL_TIMEOUT,
					allowed_updates: ["message"],
				})) as TgUpdate[];

				for (const update of updates) {
					this.offset = update.update_id + 1;
					try {
						await this.handleUpdate(update);
					} catch (err) {
						log.logWarning("[telegram] handleUpdate error", err instanceof Error ? err.message : String(err));
					}
				}
			} catch (err) {
				if (this.running) {
					log.logWarning("[telegram] Poll error — retrying in 5s", err instanceof Error ? err.message : String(err));
					await new Promise((r) => setTimeout(r, 5000));
				}
			}
		}
	}

	// ==========================================================================
	// Private — incoming message handling
	// ==========================================================================

	private async handleUpdate(update: TgUpdate): Promise<void> {
		const msg = update.message;
		if (!msg) return;
		// Ignore messages from other bots
		if (msg.from?.is_bot) return;

		const chatId = msg.chat.id;
		const threadId = msg.message_thread_id;
		const channelId = this.encodeChannel(chatId, threadId);

		// Store human-readable chat name for context
		const chatName =
			msg.chat.title ??
			(msg.chat.username ? `@${msg.chat.username}` : null) ??
			msg.chat.first_name ??
			String(chatId);
		this.chatNames.set(channelId, chatName);

		const text = (msg.text ?? msg.caption ?? "").trim();

		// ==========================================================================
		// Claim gate — bot must be claimed before it processes any messages
		// ==========================================================================

		if (!this.claim.isClaimed()) {
			// A claim QR code encodes a t.me/<bot>?start=<token> deep link — tapping it
			// sends "/start <token>" rather than the bare token, so unwrap that here.
			const startMatch = text.match(/^\/start(?:@\S+)?\s+(\S+)$/);
			const candidate = startMatch ? startMatch[1] : text;
			const result = this.claim.tryClaimWith(chatId, candidate);
			if (result === "claimed") {
				log.logInfo(`[telegram] Bot claimed by chat_id ${chatId}`);
				await this.postMessage(channelId, "✅ Bot claimed. You're all set — start chatting!");
			} else if (result === "expired") {
				await this.postMessage(channelId, "❌ Token expired. Restart Iris to get a new one.");
			} else {
				// Invalid token or no pending token — let the sender know the bot is alive
				// and waiting, rather than going silent (looks indistinguishable from broken/wrong bot).
				await this.postMessage(
					channelId,
					"This bot hasn't been claimed yet. Check your terminal/`journalctl -u iris -f` for the one-time claim token, then send it here.",
				);
			}
			return;
		}

		// Bot is claimed — only the owner gets through
		if (!this.claim.isOwner(chatId)) return;

		// Deterministic @agentname bridge shortcut — bypasses Iris's own LLM turn
		// entirely when the message opens with a registered sub-agent's name;
		// falls through to normal command/message handling below on no match.
		if (await this.tryHandleAgentMention(text, String(msg.from?.id ?? "unknown"), channelId)) return;

		// Handle bot commands
		if (text.startsWith("/")) {
			const cmd = text.split(/\s/)[0].toLowerCase().replace(/@[^@]*$/, "");
			// `/clear` is accepted as an alias for `/reset` — the conventional name in
			// other chat/CLI tools (Claude Code, ChatGPT) that users reach for instead (#109).
			if (cmd === "/reset" || cmd === "/clear") {
				await this.handler.handleReset(channelId, this);
				return;
			}
			if (cmd === "/compact") {
				await this.handler.handleCompact(channelId, this);
				return;
			}
			if (cmd === "/stop") {
				await this.handler.handleStop(channelId, this);
				return;
			}
			if (cmd === "/verbose") {
				// Slice past the first token as it actually appears in `text` (which may carry
				// a "@botname" suffix in group chats) — not `cmd`, which has that suffix already
				// stripped and would otherwise leave "@botname" stuck onto the argument.
				const firstTokenLength = text.split(/\s/)[0].length;
				const arg = text.slice(firstTokenLength).trim().toLowerCase();
				const action = parseVerboseCommand(arg ? `verbose ${arg}` : "verbose");
				if (action) {
					await this.handler.handleVerboseCommand(channelId, this, action);
					return;
				}
				// Unrecognized argument (e.g. "/verbose foo") falls through as a regular message
			}
			// Unknown commands fall through as regular messages
		}

		// Build file list
		const files: TelegramEvent["files"] = [];
		if (msg.document) {
			files.push({ fileId: msg.document.file_id, name: msg.document.file_name ?? "file", mimeType: msg.document.mime_type });
		}
		if (msg.photo) {
			const largest = msg.photo[msg.photo.length - 1];
			files.push({ fileId: largest.file_id, name: "photo.jpg", mimeType: "image/jpeg" });
		}
		if (msg.audio) {
			files.push({ fileId: msg.audio.file_id, name: msg.audio.file_name ?? "audio.mp3", mimeType: msg.audio.mime_type });
		}
		if (msg.voice) {
			files.push({ fileId: msg.voice.file_id, name: "voice.ogg", mimeType: msg.voice.mime_type ?? "audio/ogg" });
		}
		if (msg.video) {
			files.push({ fileId: msg.video.file_id, name: msg.video.file_name ?? "video.mp4", mimeType: msg.video.mime_type });
		}

		// Skip messages with no text and no files
		if (!text && files.length === 0) return;

		// Download attachments (synchronous in poll loop — acceptable for file size Telegram allows)
		const attachments: Attachment[] = [];
		for (const file of files) {
			const att = await this.downloadFile(file.fileId, channelId, file.name, String(msg.message_id));
			if (att) attachments.push(att);
		}

		const userName = msg.from?.username;
		const displayName =
			[msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") || undefined;
		const userId = String(msg.from?.id ?? "unknown");

		// Log user message
		this.logToFile(channelId, {
			date: new Date(msg.date * 1000).toISOString(),
			ts: String(msg.message_id),
			user: userId,
			userName,
			displayName,
			text,
			attachments,
			isBot: false,
		});

		const event: TelegramEvent = {
			type: "message",
			channel: channelId,
			ts: String(msg.message_id),
			user: userId,
			text: withReplyContext(text, msg.reply_to_message),
			chatId,
			threadId,
			files,
			attachments,
		};

		const queue = this.getQueue(channelId);
		// Steer into a running turn rather than queue a run of its own (issue
		// #272) — but never past messages already waiting, to keep order.
		if (queue.size() === 0 && this.handler.steer(event)) return;
		if (queue.isFull()) {
			await this.postMessage(channelId, "_Too many messages queued. Please wait._");
		} else {
			queue.enqueue(() => this.handler.handleEvent(event, this));
		}
	}
}

// ============================================================================
// Telegram context adapter
// ============================================================================

export function createTelegramContext(event: TelegramEvent, bot: TelegramBot, state: ChannelState) {
	let messageId: string | null = null;
	const extraMessageIds: string[] = [];
	let accumulatedText = "";
	let updatePromise = Promise.resolve();

	return {
		transportId: bot.transportId,
		message: {
			text: event.text,
			rawText: event.text,
			user: event.user,
			userName: event.identity ? event.user : undefined,
			channel: event.channel,
			ts: event.ts,
			attachments: (event.attachments || []).map((a) => ({ local: a.local })),
			identity: event.identity,
		},
		channelName: bot.getChatName(event.channel),
		store: state.store,
		channels: bot.getAllChats(),
		users: [],

		respond: async (text: string, shouldLog = true) => {
			updatePromise = updatePromise.then(async () => {
				accumulatedText = accumulatedText ? `${accumulatedText}\n${text}` : text;
				if (shouldLog && messageId) {
					bot.logBotResponse(event.channel, text, messageId);
				}
			});
			await updatePromise;
		},

		setStatus: async (label: string) => {
			updatePromise = updatePromise.then(async () => {
				try {
					if (messageId) {
						await bot.updateMessage(event.channel, messageId, label);
					}
				} catch (err) {
					log.logWarning("Telegram setStatus error", err instanceof Error ? err.message : String(err));
				}
			});
			await updatePromise;
		},

		replaceMessage: async (text: string) => {
			updatePromise = updatePromise.then(async () => {
				try {
					// If tool-call updates were posted in between, editing the original
					// "Thinking..." message would put the final answer above them —
					// post it fresh at the bottom instead so message order matches
					// chronological order. With no intervening messages, editing in
					// place (as before) keeps a simple exchange to a single message.
					if (messageId && extraMessageIds.length > 0) {
						await bot.deleteMessage(event.channel, messageId);
						messageId = await bot.postMessage(event.channel, text);
					} else if (messageId) {
						await bot.finalizeMessage(event.channel, messageId, text);
					} else {
						messageId = await bot.postMessage(event.channel, text);
					}
				} catch (err) {
					log.logWarning("Telegram replaceMessage error", err instanceof Error ? err.message : String(err));
				}
			});
			await updatePromise;
		},

		respondInThread: async (text: string) => {
			updatePromise = updatePromise.then(async () => {
				try {
					const id = await bot.postInThread(event.channel, messageId ?? event.ts, text);
					extraMessageIds.push(id);
				} catch (err) {
					log.logWarning("Telegram respondInThread error", err instanceof Error ? err.message : String(err));
				}
			});
			await updatePromise;
		},

		setTyping: async (isTyping: boolean) => {
			if (isTyping && !messageId) {
				updatePromise = updatePromise.then(async () => {
					try {
						if (!messageId) {
							messageId = await bot.postMessage(event.channel, "_Thinking..._");
						}
					} catch (err) {
						log.logWarning("Telegram setTyping error", err instanceof Error ? err.message : String(err));
					}
				});
				await updatePromise;
			}
		},

		uploadFile: async (filePath: string, title?: string) => {
			await bot.uploadFile(event.channel, filePath, title);
		},

		setWorking: async (_working: boolean) => {},

		deleteMessage: async () => {
			updatePromise = updatePromise.then(async () => {
				for (let i = extraMessageIds.length - 1; i >= 0; i--) {
					try { await bot.deleteMessage(event.channel, extraMessageIds[i]); } catch {}
				}
				extraMessageIds.length = 0;
				if (messageId) {
					await bot.deleteMessage(event.channel, messageId);
					messageId = null;
				}
			});
			await updatePromise;
		},

		getAccumulatedText: () => accumulatedText,
	};
}
