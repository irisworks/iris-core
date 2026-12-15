import { Workspace } from "@cloudflare/computer";
import { DurableObject } from "cloudflare:workers";
import { Harness, type ConversationView, type ConversationWatch } from "@earendil-works/pi-durable";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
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
import { OPERATION_PEEK_TIMEOUT_MS, toHistory, type HistoryEntryWire, type OperationStatus } from "./messages";
import { diffView, formatSse, SSE_PING } from "./stream";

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

	/** Durably submits a prompt; `operationId` (the caller's X-Iris-Request-Id) makes a retry a no-op. */
	async submitMessage(text: string, operationId: string): Promise<{ accepted: boolean }> {
		const receipt = await this.harness.submit(text, { operationId });
		return { accepted: receipt.accepted };
	}

	/** Waits up to `timeoutMs` for the operation to settle. The caller (router.ts) turns a thrown abort into a 504 - the run itself keeps going, readable later through getOperation. */
	async waitForMessage(operationId: string, timeoutMs: number): Promise<{ status: "done" | "unanswered"; text?: string; reason?: string }> {
		const result = await this.harness.wait(operationId, { signal: AbortSignal.timeout(timeoutMs) });
		return { status: result.status, text: result.text, reason: result.reason };
	}

	/** A non-blocking peek at one operation, for GET /sessions/:id/operations/:opId. */
	async getOperation(operationId: string): Promise<OperationStatus> {
		const pending = await this.harness.pending();
		if (pending.some((p) => p.operationId === operationId)) return { status: "pending" };
		try {
			const result = await this.harness.wait(operationId, { signal: AbortSignal.timeout(OPERATION_PEEK_TIMEOUT_MS) });
			return result.status === "done" ? { status: "done", text: result.text } : { status: "error", reason: result.reason };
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
		return toHistory(await this.harness.session().messages());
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
		return new ReadableStream<Uint8Array>({
			start: async (controller) => {
				watch = await session.watch();
				let previous: ConversationView | undefined;
				const emit = (view: ConversationView) => {
					for (const event of diffView(previous, view)) controller.enqueue(encoder.encode(formatSse(event)));
					previous = view;
				};
				emit(watch.value);
				ping = setInterval(() => controller.enqueue(encoder.encode(SSE_PING)), 15_000);
				watch.start(async (call) => {
					if (call.kind === "value") emit(call.value);
				});
			},
			cancel: () => {
				clearInterval(ping);
				void watch?.stop();
			},
		});
	}
}
