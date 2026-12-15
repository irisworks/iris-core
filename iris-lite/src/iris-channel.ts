import { Workspace } from "@cloudflare/computer";
import { DurableObject } from "cloudflare:workers";
import { Harness, type TaskId } from "@earendil-works/pi-durable";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { approvalDecision, CommandApproval, type ApprovalRequest } from "./approval";
import type { Env } from "./env";
import { fileTools, storeAttachment } from "./files";
import { LangfuseClient, langfuseConfig } from "./langfuse";

// The agent cannot schedule something that repeats more often than this; the API (POST /event) has no such limit.
const MIN_AGENT_INTERVAL_MS = 5 * 60_000;
import type { IrisExtensionOptions } from "./iris-extension";
import { applyWrite, memoryUserId, type MemoryScope } from "./memory";
import { traceTurn } from "./turn-trace";
import { irisRegistry } from "./iris-registry";
import { stubModels } from "./stub-model";

/**
 * One IrisChannel per conversation. Wraps PiHarness so it can run an AI
 * agent turn, with pi's own tables on this object's SQLite storage.
 *
 * Uses the scripted stub model for now, so a turn runs with no provider
 * key. M1.9 swaps this for the real gateway/Workers AI wiring.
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
	}

	readonly #stub = stubModels();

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
		await this.harness.submit(text, { operationId });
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
		schedules: this.ctx.id.name ? this.#schedulesFor(this.ctx.id.name) : undefined,
		fileTools: fileTools(this.#workspace),
		approval: {
			request: (request) => this.#requestApproval(request),
			close: async (taskId) => this.#closeApproval(String(taskId)),
		},
		onTurn: this.#langfuse && ((messages) => {
			const trace = traceTurn(this.#langfuse!, messages, {
				sessionId: this.ctx.id.name ?? this.ctx.id.toString(),
				transportId: this.ctx.storage.kv.get<string>("transport") ?? "api",
				userId: this.#userId(),
			});
			if (!trace) return;
			const sent = trace.flush(); // never rejects
			this.ctx.waitUntil(sent);
			return sent;
		}),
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
				instrument({ models: this.#stub.models, registry: irisRegistry(this.#iris) }),
				context,
			),
		// No maxTurns: no tool-round cap, matching core.
		defaults: { model: this.#stub.model },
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
		const token = this.env.TELEGRAM_BOT_TOKEN;
		const name = this.ctx.id.name;
		const destination = name && telegramDestination(name);
		if (!token || !destination) throw new Error("Telegram is not configured to deliver command approval requests.");
		const owner = await this.env.IRIS_WORKSPACE.getByName("workspace").getSetting("telegram_owner");
		const ownerChatId = typeof owner === "object" && owner !== null ? Reflect.get(owner, "chatId") : undefined;
		if (destination.chat_id <= 0 || ownerChatId !== destination.chat_id) {
			throw new Error("Command approvals are available only in the owner's private Telegram chat.");
		}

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
		if (request.command.length > 3000) {
			this.#closeApproval(String(request.taskId));
			throw new Error("The command is too long to show safely in an approval request.");
		}

		try {
			const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					...destination,
					text: `Iris needs approval to run this command:\n${request.command}\nReason: ${request.reason}\nReply yes to approve or no to deny. This request expires in 24 hours.`,
				}),
				signal: AbortSignal.timeout(10_000),
			});
			if (!response.ok) throw new Error("Telegram rejected the approval request.");
			const result: unknown = await response.json();
			if (
				typeof result !== "object" ||
				result === null ||
				!("ok" in result) ||
				result.ok !== true ||
				!("result" in result) ||
				typeof result.result !== "object" ||
				result.result === null ||
				!("message_id" in result.result) ||
				typeof result.result.message_id !== "number" ||
				!Number.isSafeInteger(result.result.message_id)
			) {
				throw new Error("Telegram rejected the approval request.");
			}
			this.ctx.storage.sql.exec(
				"UPDATE iris_command_approvals SET notified = 1, approval_message_id = ? WHERE task_id = ?",
				result.result.message_id,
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
}

function telegramDestination(name: string): { chat_id: number; message_thread_id?: number } | undefined {
	const match = /^tg-(n?)(\d+)(?:-(\d+))?$/.exec(name);
	if (!match) return undefined;
	const chat_id = Number(`${match[1] ? "-" : ""}${match[2]}`);
	const message_thread_id = match[3] === undefined ? undefined : Number(match[3]);
	if (!Number.isSafeInteger(chat_id) || (message_thread_id !== undefined && !Number.isSafeInteger(message_thread_id))) return undefined;
	return { chat_id, ...(message_thread_id === undefined ? {} : { message_thread_id }) };
}
