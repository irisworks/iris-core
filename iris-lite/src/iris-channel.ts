import { Workspace } from "@cloudflare/computer";
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { redactKnownSecrets, registerSecretValue } from "@irisworks/iris-runtime/redact";
import { withReplyContext } from "@irisworks/iris-runtime/telegram-format";
import { Harness, type ConversationView, type ConversationWatch, type TaskId } from "@earendil-works/pi-durable";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { approvalDecision, CommandApproval, type ApprovalRequest } from "./approval";
import type { Env } from "./env";
import { fileTools, storeAttachment } from "./files";
import { LangfuseClient, langfuseConfig } from "./langfuse";
import { receiveAttachment, type TgAttachment } from "./telegram-attachments";

// The agent cannot schedule something that repeats more often than this; the API (POST /event) has no such limit.
const MIN_AGENT_INTERVAL_MS = 5 * 60_000;
import type { IrisExtensionOptions } from "./iris-extension";
import { applyWrite, memoryUserId, type MemoryScope } from "./memory";
import { traceTurn } from "./turn-trace";
import { irisRegistry } from "./iris-registry";
import { liveModels, MODEL_API_KEY_SECRET, MODEL_PROVIDER_SETTING, MODEL_SETTING } from "./live-models";
import { OPERATION_PEEK_TIMEOUT_MS, toHistory, type HistoryEntryWire, type OperationStatus } from "./messages";
import { diffView, formatSse, redactEvent, SSE_PING } from "./stream";
import { answerText, chatTarget, commandOf, runCommand, TelegramReplies } from "./telegram-reply";

/**
 * One IrisChannel per conversation. Wraps PiHarness so it can run an AI
 * agent turn, with pi's own tables on this object's SQLite storage.
 *
 * The model is env-config by default (liveModels(this.env), resolved
 * synchronously - PiHarness needs defaults.model at construction, and a
 * secrets read is unavoidably async). A PUT /config/model override, stored
 * in IrisWorkspace, is applied in the background right after construction:
 * see #applyModelOverride.
 */
export class IrisChannel extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		// The chat memory layer. Lives in this object, so deleting the conversation deletes it.
		ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS iris_memory (content TEXT NOT NULL, updated_at INTEGER NOT NULL)");
		ctx.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS iris_command_approvals (task_id TEXT PRIMARY KEY, signal_key TEXT NOT NULL, expires_at INTEGER NOT NULL, notified INTEGER NOT NULL DEFAULT 0, approval_message_id INTEGER)",
		);
		ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS iris_approval_updates (update_id TEXT PRIMARY KEY, handled_at INTEGER NOT NULL)");
		this.#applyModelOverride().catch((error) => console.error("model override unreadable, using the env default", error));
	}

	readonly #models = liveModels(this.env);

	/**
	 * A PUT /config/model override takes effect for a session not yet
	 * created (root() is a no-op once the root exists - see its own doc
	 * comment) - so this reliably applies to a conversation's first open,
	 * but not to one already running when the override is set. Mutating the
	 * same Models instance already passed to Harness.open also means any
	 * provider it adds is visible to generation from here on, since Models
	 * is a live registry, not a frozen snapshot (HarnessOptions.models'
	 * own doc comment: "a host can replace its model configuration without
	 * reopening the Harness").
	 */
	async #applyModelOverride(): Promise<void> {
		const workspace = this.env.IRIS_WORKSPACE.getByName("workspace");
		const [provider, model, apiKey] = await Promise.all([
			workspace.getSetting(MODEL_PROVIDER_SETTING) as Promise<string | undefined>,
			workspace.getSetting(MODEL_SETTING) as Promise<string | undefined>,
			workspace.getSecret(MODEL_API_KEY_SECRET),
		]);
		if (provider === undefined && model === undefined && apiKey === undefined) return;
		const override = liveModels(this.env, { provider, model, apiKey });
		for (const p of override.models.getProviders()) this.#models.models.setProvider(p);
		await this.harness.root({ agent: { model: { provider: override.model.provider, modelId: override.model.id } } });
	}

	// The conversation's files, in this object's own SQLite, so deleting the object deletes them.
	readonly #workspace = new Workspace({ storage: this.ctx.storage });

	/**
	 * A scheduled event arrives as a message. `operationId` is the same on a retried alarm, so Pi stores it once;
	 * "keep" lets a user's stop leave the event queued instead of dropping it (nothing can send it again).
	 */
	async deliverEvent(text: string, operationId: string): Promise<void> {
		await this.harness.submit(text, { operationId, onAbort: "keep" });
	}

	/**
	 * A Telegram message from the claimed owner. `operationId` is Telegram's `update_id`: Pi stores an operation
	 * once, so Telegram sending the same update again changes nothing. Marks the conversation as Telegram, which
	 * picks its prompt profile and its user memory layer (the owner's).
	 */
	async receiveTelegram(text: string, operationId: string): Promise<void> {
		this.ctx.storage.kv.put("transport", "telegram");
		const command = commandOf(text);
		// A command is answered here and never reaches the model. A retried update (same id) does not run it twice.
		if (command) {
			if (this.ctx.storage.kv.get<string>("tg_command") === operationId) return;
			const session = this.harness.session();
			const replies = this.#replies();
			await runCommand(
				command,
				{
					reset: () => session.reset(),
					stop: () => session.abort(),
					compact: async () => (await this.harness.conversation("1")).compact(undefined, BACKGROUND_CONTEXT),
				},
				replies && ((text) => replies.notice(text)),
			);
			this.ctx.storage.kv.put("tg_command", operationId); // after it ran: a failed command is retried by Telegram
			return;
		}
		// A message during a run joins it after the current tool round; otherwise it starts one.
		await this.harness.submit(text, { operationId, whenBusy: "steer" });
	}

	// The Telegram sender for this conversation; undefined for any other transport, or before the bot token is set.
	#replies(): TelegramReplies | undefined {
		const target = chatTarget(this.ctx.id.name);
		const token = this.env.TELEGRAM_BOT_TOKEN;
		if (!target || !token || this.ctx.storage.kv.get<string>("transport") !== "telegram") return undefined;
		registerSecretValue(token); // so a reply that echoes the token is masked
		const kv = this.ctx.storage.kv;
		return new TelegramReplies({ token }, target, { get: () => kv.get<number>("tg_delivered"), set: (id) => kv.put("tg_delivered", id) });
	}

	#typingAt = 0;

	#secretsAt = 0;

	/**
	 * The redaction registry is per isolate and starts empty when this object wakes, so everything that masks output
	 * (the API routes here, the Telegram reply) loads the stored secret values first. A failed read throws: better an
	 * error than an unmasked answer. `maxAgeMs` lets a stream reuse a recent load instead of one RPC per frame.
	 */
	async #loadSecrets(maxAgeMs = 0): Promise<void> {
		if (Date.now() - this.#secretsAt < maxAgeMs) return;
		for (const value of await this.env.IRIS_WORKSPACE.getByName("workspace").secretValues()) registerSecretValue(value);
		this.#secretsAt = Date.now();
	}

	/**
	 * A Telegram message with a file (M2.8). The download happens here, not in the Worker, so it survives the Worker's
	 * request ending. A file that cannot be kept gets a short reply to the chat and nothing is sent to the agent.
	 */
	async receiveTelegramFile(
		input: { attachment: TgAttachment; caption: string; replyTo?: Parameters<typeof withReplyContext>[1] },
		operationId: string,
	): Promise<void> {
		this.ctx.storage.kv.put("transport", "telegram"); // before #replies(), which needs it
		const replies = this.#replies();
		const token = this.env.TELEGRAM_BOT_TOKEN;
		if (!replies || !token) return console.error("telegram attachment dropped: no bot token or not a Telegram conversation");
		// A Telegram retry (the update_id again) must not download and store the file a second time.
		const key = `tgfile:${operationId}`;
		let text = this.ctx.storage.kv.get<string>(key);
		if (text === undefined) {
			const result = await receiveAttachment(input.attachment, input.caption, token, (name, bytes) => this.saveAttachment(name, bytes));
			if ("reply" in result) return void (await replies.notice(result.reply));
			text = result.text;
			this.ctx.storage.kv.put(key, text);
		}
		return this.receiveTelegram(withReplyContext(text, input.replyTo), operationId);
	}

	/** A Telegram owner's yes/no can wake the one command approval held by this conversation. */
	async respondToApproval(text: string, replyToMessageId: number | undefined, operationId: string): Promise<boolean> {
		this.ctx.storage.sql.exec("DELETE FROM iris_approval_updates WHERE handled_at <= ?", Date.now() - 24 * 60 * 60 * 1000);
		const handled = this.ctx.storage.sql
			.exec<{ update_id: string }>("SELECT update_id FROM iris_approval_updates WHERE update_id = ?", operationId)
			.toArray();
		if (handled.length) return true;
		const approved = approvalDecision(text);
		if (approved === undefined || !Number.isSafeInteger(replyToMessageId)) return false;
		const pending = this.ctx.storage.sql
			.exec<{ task_id: TaskId; signal_key: string }>(
				"SELECT task_id, signal_key FROM iris_command_approvals WHERE expires_at > ? AND approval_message_id = ?",
				Date.now(),
				replyToMessageId,
			)
			.toArray();
		if (pending.length !== 1) return false;
		const request = pending[0];
		const result = await this.harness.signal(request.task_id, CommandApproval, request.signal_key, { approved });
		if (result === "delivered" || result === "duplicate" || result === "closed" || result === "not_found") {
			this.ctx.storage.sql.exec("INSERT OR IGNORE INTO iris_approval_updates VALUES (?, ?)", operationId, Date.now());
			this.#closeApproval(String(request.task_id));
			return true;
		}
		throw new Error("Could not submit the command approval decision.");
	}

	/** Stores an uploaded file in the workspace (same caps as the file tools); used by the attachments route (and Telegram attachments, M2.8). */
	saveAttachment(name: string, bytes: Uint8Array) {
		return storeAttachment(this.#workspace, name, bytes);
	}

	// shortcut: nothing writes "userId" yet (the sessions API, M1.8, will); Telegram's owner is fixed.
	#userId(): string | undefined {
		return memoryUserId(this.ctx.storage.kv.get<string>("transport"), this.ctx.storage.kv.get<string>("userId"));
	}

	// The schedule tool's view of the workspace object: this conversation's events only.
	#schedulesFor(channelId: string): NonNullable<IrisExtensionOptions["schedules"]> {
		const workspace = () => this.env.IRIS_WORKSPACE.getByName("workspace");
		return {
			create: (event) => workspace().createSchedule({ ...event, channelId }, { minIntervalMs: MIN_AGENT_INTERVAL_MS }),
			list: () => workspace().listSchedules(channelId),
			cancel: (id) => workspace().cancelSchedule(id, channelId),
		};
	}

	// Tracing is off unless the Langfuse keys are set.
	readonly #langfuse = (() => {
		const config = langfuseConfig(this.env);
		return config && new LangfuseClient(config);
	})();

	readonly #iris: IrisExtensionOptions = {
		onAnswer: async (entryId, messages) => {
			try {
				await this.#loadSecrets(); // the registry is empty after a wake
				await this.#replies()?.deliver(entryId, answerText(messages));
			} catch (error) {
				console.error("could not send the reply", error); // never fail the run over a send
			}
		},
		onRequest: () => {
			const now = Date.now();
			if (now - this.#typingAt < 4000) return; // Telegram shows "typing" for ~5 s
			this.#typingAt = now;
			const sent = this.#replies()?.typing();
			if (sent) this.ctx.waitUntil(sent);
		},
		schedules: this.ctx.id.name ? this.#schedulesFor(this.ctx.id.name) : undefined,
		fileTools: fileTools(this.#workspace),
		approval: {
			request: (request) => this.#requestApproval(request),
			close: async (taskId) => this.#closeApproval(String(taskId)),
		},
		limitedModel: this.#models.selectedProvider === "workers-ai",
		secrets: {
			list: () => this.env.IRIS_WORKSPACE.getByName("workspace").listSecrets(),
			get: (name) => this.env.IRIS_WORKSPACE.getByName("workspace").getSecret(name),
		},
		// Always touches the registry so the session list stays fresh; also traces to Langfuse when configured.
		// Fire-and-forget: a registry hiccup must not stop the turn from answering.
		onTurn: (messages) => {
			const touched = this.env.IRIS_WORKSPACE.getByName("workspace")
				.touchSession(this.ctx.id.name ?? this.ctx.id.toString())
				.catch((error) => console.error("touchSession failed", error));
			this.ctx.waitUntil(touched);
			if (!this.#langfuse) return;
			const trace = traceTurn(this.#langfuse, messages, {
				sessionId: this.ctx.id.name ?? this.ctx.id.toString(),
				transportId: this.ctx.storage.kv.get<string>("transport") ?? "api",
				userId: this.#userId(),
			});
			if (!trace) return;
			const sent = trace.flush(); // never rejects
			this.ctx.waitUntil(sent);
			return sent;
		},
		memory: {
			read: async (scope: MemoryScope) => {
				if (scope === "chat") {
					return this.ctx.storage.sql.exec<{ content: string }>("SELECT content FROM iris_memory").toArray()[0]?.content ?? "";
				}
				const workspace = this.env.IRIS_WORKSPACE.getByName("workspace");
				if (scope === "global") return workspace.readMemory("global", "");
				const userId = this.#userId();
				return userId === undefined ? undefined : workspace.readMemory("user", userId);
			},
			write: async (scope: MemoryScope, mode, content) => {
				if (scope === "chat") {
					const current = this.ctx.storage.sql.exec<{ content: string }>("SELECT content FROM iris_memory").toArray()[0]?.content ?? "";
					const result = applyWrite(current, mode, content);
					if ("error" in result) return result.error;
					this.ctx.storage.sql.exec("DELETE FROM iris_memory");
					this.ctx.storage.sql.exec("INSERT INTO iris_memory VALUES (?, ?)", result.content, Date.now());
					return undefined;
				}
				const workspace = this.env.IRIS_WORKSPACE.getByName("workspace");
				if (scope === "global") return workspace.writeMemory("global", "", mode, content);
				const userId = this.#userId();
				return userId === undefined ? "This conversation has no user memory." : workspace.writeMemory("user", userId, mode, content);
			},
		},
		// shortcut: nothing writes "transport" yet, so every conversation is "api"; Telegram (M2.5) sets it.
		transportId: () => this.ctx.storage.kv.get<string>("transport") ?? "api",
		constitutionOverride: async () => {
			try {
				const value = await this.env.IRIS_WORKSPACE.getByName("workspace").getSetting("constitution_override");
				return typeof value === "string" ? value : undefined;
			} catch (error) {
				// A broken setting must not stop the conversation: fall back to the built-in constitution.
				console.error("constitution_override unreadable, using the built-in constitution", error);
				return undefined;
			}
		},
	};

	readonly harness = new PiHarness({
		harness: ({ storage, context, instrument }) =>
			Harness.open(
				storage,
				instrument({ models: this.#models.models, registry: irisRegistry(this.#iris) }),
				context,
			),
		// No maxTurns: no tool-round cap, matching core.
		defaults: { model: this.#models.model },
	});
	readonly lifecycle = Lifecycle.install(this).use(this.harness);

	/** Wipes every table in this object - pi's own, iris_memory, the workspace files. Called by IrisWorkspace.deleteSession(); idempotent, since wiping an already-empty object is a no-op. */
	deleteConversation(): void {
		this.ctx.storage.deleteAll();
	}

	async #requestApproval(request: ApprovalRequest): Promise<void> {
		if (this.ctx.storage.kv.get<string>("transport") !== "telegram") {
			throw new Error("Command approval is available only in Telegram conversations.");
		}
		const name = this.ctx.id.name;
		const destination = chatTarget(name);
		const replies = this.#replies();
		if (!destination || !replies) throw new Error("Telegram is not configured to deliver command approval requests.");
		const owner = await this.env.IRIS_WORKSPACE.getByName("workspace").getSetting("telegram_owner");
		const ownerChatId = typeof owner === "object" && owner !== null ? Reflect.get(owner, "chatId") : undefined;
		if (destination.chatId <= 0 || ownerChatId !== destination.chatId) {
			throw new Error("Command approvals are available only in the owner's private Telegram chat.");
		}
		if (request.command.length > 3000) throw new Error("The command is too long to show safely in an approval request.");
		await this.#loadSecrets();
		const command = redactKnownSecrets(request.command);
		const redactionNote = command === request.command ? "" : "\n[Stored secret values are redacted.]";

		this.ctx.storage.sql.exec("DELETE FROM iris_command_approvals WHERE expires_at <= ?", Date.now());
		const existing = this.ctx.storage.sql
			.exec<{ task_id: string }>("SELECT task_id FROM iris_command_approvals WHERE task_id != ? LIMIT 1", String(request.taskId))
			.toArray();
		if (existing.length) throw new Error("Another command is already waiting for approval in this conversation.");

		this.ctx.storage.sql.exec(
			"INSERT OR IGNORE INTO iris_command_approvals (task_id, signal_key, expires_at) VALUES (?, ?, ?)",
			String(request.taskId),
			request.key,
			request.expiresAt,
		);
		const row = this.ctx.storage.sql
			.exec<{ notified: number }>("SELECT notified FROM iris_command_approvals WHERE task_id = ?", String(request.taskId))
			.toArray()[0];
		if (row?.notified) return;

		try {
			const messageId = await replies.approval(
				`Iris needs approval to run this command:\n${command}${redactionNote}\nReason: ${request.reason}\nReply yes to approve or no to deny. This request expires in 24 hours.`,
			);
			this.ctx.storage.sql.exec(
				"UPDATE iris_command_approvals SET notified = 1, approval_message_id = ? WHERE task_id = ?",
				messageId,
				String(request.taskId),
			);
		} catch {
			this.#closeApproval(String(request.taskId));
			throw new Error("Could not deliver the command approval request to Telegram.");
		}
	}

	#closeApproval(taskId: string): void {
		this.ctx.storage.sql.exec("DELETE FROM iris_command_approvals WHERE task_id = ?", taskId);
	}

	/** Durably submits a prompt; `operationId` (the caller's X-Iris-Request-Id) makes a retry a no-op. */
	async submitMessage(text: string, operationId: string): Promise<{ accepted: boolean }> {
		const receipt = await this.harness.submit(text, { operationId });
		return { accepted: receipt.accepted };
	}

	/** Waits up to `timeoutMs` for the operation to settle. The caller (router.ts) turns a thrown abort into a 504 - the run itself keeps going, readable later through getOperation. */
	async waitForMessage(operationId: string, timeoutMs: number): Promise<{ status: "done" | "unanswered"; text?: string; reason?: string }> {
		const result = await this.harness.wait(operationId, { signal: AbortSignal.timeout(timeoutMs) });
		await this.#loadSecrets();
		return { status: result.status, text: mask(result.text), reason: mask(result.reason) };
	}

	/** A non-blocking peek at one operation, for GET /sessions/:id/operations/:opId. */
	async getOperation(operationId: string): Promise<OperationStatus> {
		const pending = await this.harness.pending();
		if (pending.some((p) => p.operationId === operationId)) return { status: "pending" };
		try {
			const result = await this.harness.wait(operationId, { signal: AbortSignal.timeout(OPERATION_PEEK_TIMEOUT_MS) });
			await this.#loadSecrets();
			return result.status === "done" ? { status: "done", text: mask(result.text) } : { status: "error", reason: mask(result.reason) };
		} catch {
			// Neither queued/running nor settled within the peek window - an unknown or stale id. Pending is the honest "don't know yet" answer.
			return { status: "pending" };
		}
	}

	/** Pi abort(): stops the session's in-flight run, cleanly. */
	stopConversation(): Promise<boolean> {
		return this.harness.session().abort();
	}

	/** Pi reset(): starts a fresh context. Old entries stay stored behind the reset marker; messages() (getHistory) only sees what comes after it. */
	resetConversation(handoff?: string): Promise<void> {
		return this.harness.session().reset(handoff);
	}

	/** The active transcript since the newest reset, in core's log.jsonl shape - see messages.ts's toHistory() for why this isn't the raw EntryRecord[]. */
	async getHistory(): Promise<HistoryEntryWire[]> {
		const history = toHistory(await this.harness.session().messages());
		await this.#loadSecrets();
		return history.map((h) => ({ ...h, text: redactKnownSecrets(h.text) }));
	}

	/**
	 * A flagged simplification of core's inject-turn (see the M1.8 plan doc):
	 * core appends a silent log entry with no model call; PiHarness's surface
	 * has no "append, don't run" primitive, so this submits the note as a real
	 * (fast) turn under its own entry kind - visible in history like core's
	 * `[team]: ...` convention, but unlike core, the model does see it.
	 */
	async injectTurn(text: string, operationId: string): Promise<{ accepted: boolean }> {
		const receipt = await this.harness.submit(text, { operationId, entry: { kind: "iris.inject-turn", data: { text } } });
		return { accepted: receipt.accepted };
	}

	/**
	 * SSE stream of this conversation's live view (thinking/status/tool/final/
	 * file events, :ping keep-alive). No replay: a reconnect starts from the
	 * current view, same as core's own stream route.
	 */
	streamEvents(): ReadableStream<Uint8Array> {
		const session = this.harness.session();
		const encoder = new TextEncoder();
		let ping: ReturnType<typeof setInterval> | undefined;
		let watch: ConversationWatch | undefined;
		let cancelled = false;
		return new ReadableStream<Uint8Array>({
			start: async (controller) => {
				await this.#loadSecrets();
				watch = await session.watch();
				let previous: ConversationView | undefined;
				const emit = (view: ConversationView) => {
					for (const event of diffView(previous, view)) controller.enqueue(encoder.encode(formatSse(redactEvent(event, redactKnownSecrets))));
					previous = view;
				};
				emit(watch.value);
				ping = setInterval(() => controller.enqueue(encoder.encode(SSE_PING)), 15_000);
				// One at a time, in arrival order: the secrets load is async, and a later view must not overtake an earlier one.
				let queue: Promise<void> = Promise.resolve();
				watch.start(async (call) => {
					if (call.kind !== "value") return;
					queue = queue
						.then(async () => {
							await this.#loadSecrets(5_000);
							if (!cancelled) emit(call.value);
						})
						.catch((error) => {
							console.error("stream stopped: could not load the secrets to mask with", error);
							if (!cancelled) controller.error(error); // never send a frame that could not be masked
						});
					await queue;
				});
			},
			cancel: () => {
				cancelled = true;
				clearInterval(ping);
				void watch?.stop();
			},
		});
	}
}

const mask = (text: string | undefined) => (text === undefined ? undefined : redactKnownSecrets(text));
