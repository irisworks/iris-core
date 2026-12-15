import { Workspace } from "@cloudflare/computer";
import { DurableObject } from "cloudflare:workers";
import { Harness } from "@earendil-works/pi-durable";
import { Browser, browserRun } from "agents/browser";
import { browserTool } from "agents/browser/pi";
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

	readonly #browser = new Browser({ provider: browserRun(this.env.BROWSER) });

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
		browserTool: browserTool({ browser: this.#browser, loader: this.env.LOADER }),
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
	readonly lifecycle = Lifecycle.install(this).use(this.#browser).use(this.harness);

	/** Wipes every table in this object - pi's own, iris_memory, the workspace files. Called by IrisWorkspace.deleteSession(); idempotent, since wiping an already-empty object is a no-op. */
	deleteConversation(): void {
		this.ctx.storage.deleteAll();
	}
}
