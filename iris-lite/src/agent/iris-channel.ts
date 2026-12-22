import { Workspace } from "@cloudflare/computer";
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { redactKnownSecrets, registerSecretValue } from "@irisworks/iris-runtime/redact";
import { withReplyContext } from "@irisworks/iris-runtime/telegram-format";
import { Harness, type ConversationView, type ConversationWatch } from "@earendil-works/pi-durable";
import { Browser, browserRun } from "agents/browser";
import { browserTool } from "agents/browser/pi";
import { webFetchTool } from "agents/webfetch/pi";
import { webSearchTool } from "agents/websearch/pi";
import { mcpBridge } from "../mcp/mcp-bridge";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { CommandApproval, type ApprovalRequest } from "../tools/approval";
import { ApprovalStore } from "../tools/approval-store";
import type { Env } from "../env";
import { fileTools, readAttachment, storeAttachment } from "../tools/files";
import { LangfuseClient, langfuseConfig } from "../observability/langfuse";
import { receiveAttachment, type TgAttachment } from "../transports/telegram/telegram-attachments";

// The agent cannot schedule something that repeats more often than this; the API (POST /event) has no such limit.
const MIN_AGENT_INTERVAL_MS = 5 * 60_000;
import type { IrisExtensionOptions } from "./iris-extension";
import { applyWrite, memoryUserId, type MemoryScope } from "./memory";
import { traceTurn } from "../observability/turn-trace";
import { irisRegistry } from "./iris-registry";
import {
	liveModels,
	MODEL_API_KEY_SECRET,
	MODEL_BASE_URL_SETTING,
	MODEL_COST_INPUT_SETTING,
	MODEL_COST_OUTPUT_SETTING,
	MODEL_PROVIDER_SETTING,
	MODEL_REGION_SETTING,
	MODEL_SETTING,
} from "../models/live-models";
import { DEFAULT_MESSAGE_TIMEOUT_MS, OPERATION_PEEK_TIMEOUT_MS, toHistory, type HistoryEntryWire, type OperationStatus } from "./messages";
import { diffView, formatSse, redactEvent, SSE_PING } from "./stream";
import { chatTarget, commandOf, deliverAnswer, EMPTY_ANSWER_REPLY, MODEL_ERROR_REPLY, runCommand, TelegramReplies } from "../transports/telegram/telegram-reply";
import { availableSkills } from "../skills";
import { runCodeBackend, runCodeTool } from "../tools/run-code";
import { runSandboxCommand, SANDBOX_IDLE_MS, stopSandbox } from "../tools/sandbox";
import { SERVICES } from "../tools/service-fetch";

const WEB_SEARCH_PROVIDERS = new Set(["ceramic", "exa", "linkup"]);

const SANDBOX_IDLE_UNTIL_KEY = "sandbox_idle_until";
const RUN_WATCHDOG_UNTIL_KEY = "run_watchdog_until";
const RUN_WATCHDOG_MS = 90_000;

// { provider } when IRIS_WEB_SEARCH_PROVIDER names one web_search accepts, otherwise {}: an
// unset or unrecognized value falls through to the Web Search API's own default (ceramic)
// rather than failing the tool.
function webSearchProviderOption(value: string | undefined): { provider: "ceramic" | "exa" | "linkup" } | Record<string, never> {
	return value !== undefined && WEB_SEARCH_PROVIDERS.has(value) ? { provider: value as "ceramic" | "exa" | "linkup" } : {};
}

/**
 * One IrisChannel per conversation. Wraps PiHarness so it can run an AI
 * agent turn, with pi's own tables on this object's SQLite storage.
 *
 * The model is env-config by default (liveModels(this.env), resolved
 * synchronously - PiHarness needs defaults.model at construction). A
 * PUT /config/model override is refreshed and applied before every new turn,
 * so a cold object's first turn and existing sessions use the latest config.
 */
export class IrisChannel extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		// The chat memory layer. Lives in this object, so deleting the conversation deletes it.
		ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS iris_memory (content TEXT NOT NULL, updated_at INTEGER NOT NULL)");
	}

	readonly #models = liveModels(this.env);

	#appliedModel = "";

	/**
	 * Refreshes model settings and applies them to this session before a turn starts. A stored setting that cannot
	 * be applied (an unreadable key after an encryption-key rotation, say) keeps the current model: it must not
	 * fail every message.
	 */
	async #applyModelOverride(): Promise<void> {
		try {
			await this.#refreshModel();
		} catch (error) {
			console.error("model override failed; keeping the current model", error);
		}
	}

	async #refreshModel(): Promise<void> {
		const workspace = this.env.IRIS_WORKSPACE.getByName("workspace");
		const [provider, model, baseUrl, region, apiKey, costPerMillionInput, costPerMillionOutput] = await Promise.all([
			workspace.getSetting(MODEL_PROVIDER_SETTING) as Promise<string | undefined>,
			workspace.getSetting(MODEL_SETTING) as Promise<string | undefined>,
			workspace.getSetting(MODEL_BASE_URL_SETTING) as Promise<string | undefined>,
			workspace.getSetting(MODEL_REGION_SETTING) as Promise<string | undefined>,
			workspace.getSecret(MODEL_API_KEY_SECRET),
			workspace.getSetting(MODEL_COST_INPUT_SETTING) as Promise<number | undefined>,
			workspace.getSetting(MODEL_COST_OUTPUT_SETTING) as Promise<number | undefined>,
		]);
		if (provider === undefined && model === undefined && baseUrl === undefined && region === undefined && apiKey === undefined) return;
		const override = liveModels(this.env, { provider, model, baseUrl, region, apiKey, costPerMillionInput, costPerMillionOutput });
		for (const p of override.models.getProviders()) this.#models.models.setProvider(p);
		// The limited-model note (and anything else keyed on which provider is actually in use) must
		// follow this override, not the deploy-time snapshot `liveModels(this.env)` took at construction.
		this.#models.selectedProvider = override.selectedProvider;
		const modelRef = { provider: override.model.provider, modelId: override.model.id };
		const root = await this.harness.root({ agent: { model: modelRef } });
		const applied = `${modelRef.provider}/${modelRef.modelId}`;
		if (!root.created && applied !== this.#appliedModel) {
			await root.session.setModel({ provider: modelRef.provider, id: modelRef.modelId });
		}
		this.#appliedModel = applied;
	}

	// The conversation's files, in this object's own SQLite, so deleting the object deletes them.
	readonly #workspace = new Workspace({
		storage: this.ctx.storage,
		backends: this.env.LOADER ? [runCodeBackend(this.env.LOADER)] : [],
	});

	readonly #browser =
		this.env.BROWSER && this.env.LOADER ? { browser: new Browser({ provider: browserRun(this.env.BROWSER) }), loader: this.env.LOADER } : undefined;

	/**
	 * A scheduled event arrives as a message. `operationId` is the same on a retried alarm, so Pi stores it once;
	 * "keep" lets a user's stop leave the event queued instead of dropping it (nothing can send it again).
	 */
	async deliverEvent(text: string, operationId: string): Promise<void> {
		await this.#applyModelOverride();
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
					reset: async () => {
						await session.abort();
						this.#approvals.clear();
						await session.reset();
					},
					stop: () => (this.#approvals.clear(), session.abort()),
					compact: async () => (await this.harness.conversation("1")).compact(undefined, BACKGROUND_CONTEXT),
				},
				replies && ((text) => replies.notice(text)),
			);
			this.ctx.storage.kv.put("tg_command", operationId); // after it ran: a failed command is retried by Telegram
			return;
		}
		// A message during a run joins it after the current tool round; otherwise it starts one.
		await this.#applyModelOverride();
		await this.harness.submit(text, { operationId, whenBusy: "steer" });
		// onAnswer (replyHook) only fires for a run that answers - a run that fails outright (model_error, no_model,
		// ...) never reaches it, so without this the chat just stays silent (IRIS-329). Backgrounded: the webhook
		// response must not wait on the model.
		this.ctx.waitUntil(this.#notifyIfFailed(operationId));
	}

	/** Tells the chat, generically, when `operationId`'s turn ended without an answer; logs the real reason. */
	async #notifyIfFailed(operationId: string): Promise<void> {
		try {
			const result = await this.harness.wait(operationId, { signal: AbortSignal.timeout(DEFAULT_MESSAGE_TIMEOUT_MS) });
			if (result.status !== "unanswered") return;
			const detail = await this.#failureDetail(result);
			console.error(`telegram operation ${operationId} failed (${result.reason}${detail ? `: ${redactKnownSecrets(detail)}` : ""})`);
			await this.#loadSecrets();
			const sent = this.#replies()?.notice(MODEL_ERROR_REPLY);
			if (sent) await sent;
		} catch (error) {
			console.error("could not check whether the telegram turn failed", error);
		}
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
	respondToApproval(text: string, replyToMessageId: number | undefined, operationId: string): Promise<boolean> {
		return this.#approvals.respond(text, replyToMessageId, operationId);
	}

	/** Stores an uploaded file in the workspace (same caps as the file tools); used by the attachments route (and Telegram attachments, M2.8). */
	saveAttachment(name: string, bytes: Uint8Array) {
		return storeAttachment(this.#workspace, name, bytes);
	}

	/** Runs a command in the sandbox, with the idle stop re-armed before and after so a long command is never cut off. */
	async #runInSandbox(command: string): Promise<{ text: string; isError: boolean }> {
		await this.#armSandboxIdle();
		try {
			return await runSandboxCommand(this.ctx.container, command);
		} finally {
			await this.#armSandboxIdle();
		}
	}

	async #armSandboxIdle(): Promise<void> {
		this.ctx.storage.kv.put(SANDBOX_IDLE_UNTIL_KEY, Date.now() + SANDBOX_IDLE_MS);
		await this.#scheduleEarliestAlarm();
	}

	/**
	 * Arms (or refreshes) a short watchdog every time the model actually starts a request (IRIS-349: a run can
	 * hang forever with no text ever arriving, not even the usual empty-answer fallback, because it never
	 * reaches a "done" state at all to trigger it - seen both right after a command-approval denial's own
	 * follow-up reply, and on a plain message once an unrelated pending approval resolved). Tied to an actual
	 * request, not to submission: a message only queued behind a pending approval, which can genuinely wait up
	 * to 24h, never starts this clock, only the attempt that is actually under way does. 90s is generous for
	 * one model turn; the alarm only acts if something is still genuinely pending when it fires, so a turn that
	 * finishes normally first is never affected by it.
	 */
	async #armRunWatchdog(): Promise<void> {
		this.ctx.storage.kv.put(RUN_WATCHDOG_UNTIL_KEY, Date.now() + RUN_WATCHDOG_MS);
		await this.#scheduleEarliestAlarm();
	}

	/** This object has one alarm; both the sandbox idle stop and the run watchdog share it, whichever is sooner. */
	async #scheduleEarliestAlarm(): Promise<void> {
		const due = [this.ctx.storage.kv.get<number>(SANDBOX_IDLE_UNTIL_KEY), this.ctx.storage.kv.get<number>(RUN_WATCHDOG_UNTIL_KEY)].filter(
			(value): value is number => typeof value === "number",
		);
		if (due.length) await this.ctx.storage.setAlarm(Math.min(...due));
	}

	/** Handles whichever of this object's alarm purposes is due (see #armSandboxIdle and #armRunWatchdog). */
	async alarm(): Promise<void> {
		const now = Date.now();
		const sandboxUntil = this.ctx.storage.kv.get<number>(SANDBOX_IDLE_UNTIL_KEY);
		if (sandboxUntil !== undefined && now >= sandboxUntil) {
			this.ctx.storage.kv.delete(SANDBOX_IDLE_UNTIL_KEY);
			await stopSandbox(this.ctx.container);
		}
		const watchdogUntil = this.ctx.storage.kv.get<number>(RUN_WATCHDOG_UNTIL_KEY);
		if (watchdogUntil !== undefined && now >= watchdogUntil) {
			this.ctx.storage.kv.delete(RUN_WATCHDOG_UNTIL_KEY);
			// A run waiting on the owner is not hung (it may wait 24 h); the model request after the answer re-arms this.
			if (!this.#approvals.hasPending() && (await this.harness.pending()).length > 0) {
				await this.harness.abort();
				const sent = this.#replies()?.notice(EMPTY_ANSWER_REPLY);
				if (sent) this.ctx.waitUntil(sent);
			}
		}
		await this.#scheduleEarliestAlarm();
	}

	/** Wakes the conversation object without submitting a message. */
	warm(): void {}

	/** Aborts the conversation's active agent turn. */
	abort(): Promise<boolean> {
		this.#approvals.clear();
		return this.harness.abort();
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
				await deliverAnswer(this.#replies(), entryId, messages, console.warn);
			} catch (error) {
				console.error("could not send the reply", error); // never fail the run over a send
			}
		},
		onRequest: () => {
			// Refreshed on every actual model request, never while merely queued behind a pending human
			// approval (IRIS-349): the run can genuinely wait up to 24h for that, and only an attempt that
			// is actively under way should ever be judged stuck.
			this.ctx.waitUntil(this.#armRunWatchdog());
			const now = Date.now();
			if (now - this.#typingAt < 4000) return; // Telegram shows "typing" for ~5 s
			this.#typingAt = now;
			const sent = this.#replies()?.typing();
			if (sent) this.ctx.waitUntil(sent);
		},
		schedules: this.ctx.id.name ? this.#schedulesFor(this.ctx.id.name) : undefined,
		fileTools: fileTools(this.#workspace),
		bash: this.env.IRIS_SANDBOX_ENABLED === "true" ? (command) => this.#runInSandbox(command) : undefined,
		browserTool: this.#browser ? browserTool(this.#browser) : undefined,
		runCodeTool: this.env.LOADER ? runCodeTool(this.#workspace) : undefined,
		webFetchTool: webFetchTool({ binding: this.env.AI }),
		webSearchTool: webSearchTool({ binding: this.env.AI, ...webSearchProviderOption(this.env.IRIS_WEB_SEARCH_PROVIDER) }),
		approval: {
			request: (request) => this.#requestApproval(request),
			close: async (taskId) => this.#approvals.close(String(taskId)),
			canAsk: () => this.#canAskApproval(),
		},
		// limitedModel is recomputed fresh in #irisWithMcp(), which is what irisRegistry actually gets -
		// same reason skillsIndex is too (both depend on state that can change after construction).
		secrets: {
			list: () => this.env.IRIS_WORKSPACE.getByName("workspace").listSecrets(),
			get: (name) => this.env.IRIS_WORKSPACE.getByName("workspace").getSecret(name),
		},
		emailFrom: this.env.IRIS_EMAIL_FROM ?? "Iris <iris@example.com>",
		audio: { read: (path) => readAttachment(this.#workspace, path) },
		// Always touches the registry so the session list stays fresh; also traces to Langfuse when configured.
		// Fire-and-forget: a registry hiccup must not stop the turn from answering.
		onTurn: (messages) => {
			const sessionId = this.ctx.id.name;
			const workspace = this.env.IRIS_WORKSPACE.getByName("workspace");
			const touched = workspace
				.touchSession(sessionId ?? this.ctx.id.toString())
				.then(() => (sessionId ? workspace.publishSessionActivity(sessionId) : undefined))
				.catch((error) => console.error("touchSession failed", error));
			this.ctx.waitUntil(touched);
			if (!this.#langfuse) return;
			const trace = traceTurn(this.#langfuse, messages, {
				sessionId: sessionId ?? this.ctx.id.toString(),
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

	// Connects every configured MCP server fresh for this wake (never baked into the deploy), and folds the result
	// into #iris: its tools, and the ready server names for requires: mcp:<server> skills. A server that cannot be
	// reached is skipped with a warning by mcpBridge itself; this never throws.
	async #irisWithMcp(): Promise<IrisExtensionOptions> {
		const workspace = this.env.IRIS_WORKSPACE.getByName("workspace");
		const servers = await workspace.listMcpServers();
		const { tools: mcpTools, ready } = await mcpBridge(servers, { get: (name) => workspace.getSecret(name) });
		// send_email and transcribe_audio must not be offered as callable tools before their key
		// exists (#342): the agent otherwise claims "I can send email" and only fails at the
		// point of actually calling it, because #iris sets emailFrom/audio unconditionally.
		const secretNames = new Set((await workspace.listSecrets()).map((s) => s.name));
		const emailFrom = secretNames.has(SERVICES.resend.secret) ? this.#iris.emailFrom : undefined;
		const audio = secretNames.has(SERVICES.openai.secret) ? this.#iris.audio : undefined;
		return {
			...this.#iris,
			mcpTools,
			emailFrom,
			audio,
			// Not the #iris literal's own frozen-at-construction value (IRIS-334): a PUT /config/model
			// override updates this.#models.selectedProvider in place (#refreshModel), so this must be
			// read fresh here, at the point the registry is actually built for this turn.
			limitedModel: this.#models.selectedProvider === "workers-ai",
			skillsIndex: availableSkills(this.env, ready).map((skill) => ({ name: skill.name, description: skill.description })),
		};
	}

	readonly harness = new PiHarness({
		harness: async ({ storage, context, instrument }) =>
			Harness.open(
				storage,
				instrument({ models: this.#models.models, registry: await irisRegistry(await this.#irisWithMcp(), this.env) }),
				context,
			),
		// No maxTurns: no tool-round cap, matching core.
		defaults: { model: this.#models.model },
	});
	readonly lifecycle = this.#browser
		? Lifecycle.install(this).use(this.#browser.browser).use(this.harness)
		: Lifecycle.install(this).use(this.harness);

	readonly #approvals = new ApprovalStore(this.ctx.storage.sql, (taskId, key, approved) =>
		this.harness.signal(taskId, CommandApproval, key, { approved }),
	);

	/** Wipes every table in this object - pi's own, iris_memory, the workspace files. Called by IrisWorkspace.deleteSession(); idempotent, since wiping an already-empty object is a no-op. */
	deleteConversation(): void {
		this.ctx.storage.deleteAll();
	}

	/** This conversation's chat id and the claimed owner's, for the approval-only-in-the-owner's-private-chat check. Undefined when either is unknowable (not Telegram, no destination, no claimed owner). */
	async #approvalChatIds(): Promise<{ chatId: number; ownerChatId: unknown } | undefined> {
		if (this.ctx.storage.kv.get<string>("transport") !== "telegram") return undefined;
		const destination = chatTarget(this.ctx.id.name);
		if (!destination) return undefined;
		const owner = await this.env.IRIS_WORKSPACE.getByName("workspace").getSetting("telegram_owner");
		return { chatId: destination.chatId, ownerChatId: typeof owner === "object" && owner !== null ? Reflect.get(owner, "chatId") : undefined };
	}

	/** Whether this exact conversation is the claimed owner's private chat - the only place a command approval can be asked or answered (IRIS-348). Re-derived every call, never cached, so nothing upstream can go stale and let a confirm-class command through unchecked. */
	async #canAskApproval(): Promise<boolean> {
		const ids = await this.#approvalChatIds();
		return ids !== undefined && ids.chatId > 0 && ids.ownerChatId === ids.chatId;
	}

	async #requestApproval(request: ApprovalRequest): Promise<void> {
		const ids = await this.#approvalChatIds();
		if (!ids) throw new Error("Command approval is available only in Telegram conversations.");
		const replies = this.#replies();
		if (!replies) throw new Error("Telegram is not configured to deliver command approval requests.");
		await this.#loadSecrets();
		await this.#approvals.request(request, {
			chatId: ids.chatId,
			ownerChatId: ids.ownerChatId,
			redact: redactKnownSecrets,
			send: (text, html) => replies.approval(text, html),
		});
	}

	/** Durably submits a prompt; `operationId` (the caller's X-Iris-Request-Id) makes a retry a no-op. */
	async submitMessage(text: string, operationId: string): Promise<{ accepted: boolean }> {
		await this.#applyModelOverride();
		const receipt = await this.harness.submit(text, { operationId });
		return { accepted: receipt.accepted };
	}

	/** Waits up to `timeoutMs` for the operation to settle. The caller (router.ts) turns a thrown abort into a 504 - the run itself keeps going, readable later through getOperation. */
	async waitForMessage(operationId: string, timeoutMs: number): Promise<{ status: "done" | "unanswered"; text?: string; reason?: string; detail?: string }> {
		const result = await this.harness.wait(operationId, { signal: AbortSignal.timeout(timeoutMs) });
		await this.#loadSecrets();
		return { status: result.status, text: answeredText(result), reason: mask(result.reason), detail: mask(await this.#failureDetail(result)) };
	}

	/** A non-blocking peek at one operation, for GET /sessions/:id/operations/:opId. */
	async getOperation(operationId: string): Promise<OperationStatus> {
		const pending = await this.harness.pending();
		if (pending.some((p) => p.operationId === operationId)) return { status: "pending" };
		try {
			const result = await this.harness.wait(operationId, { signal: AbortSignal.timeout(OPERATION_PEEK_TIMEOUT_MS) });
			await this.#loadSecrets();
			return result.status === "done"
				? { status: "done", text: answeredText(result) }
				: { status: "error", reason: mask(result.reason), detail: mask(await this.#failureDetail(result)) };
		} catch {
			// Neither queued/running nor settled within the peek window - an unknown or stale id. Pending is the honest "don't know yet" answer.
			return { status: "pending" };
		}
	}

	/**
	 * The real reason a run failed (IRIS-329): `PiHarness.wait()` only reports pi-durable's generic `reason`
	 * category (`model_error`, `no_model`, ...), not the model's own error text - pi-durable tracks that
	 * separately as `pi.live.runFailure.detail`, which this reads straight from the live view instead. A
	 * conversation runs one turn at a time, so by the time an `unanswered` wait resolves, no later run has had
	 * the chance to overwrite it; the `reason` match is a cheap extra guard against that race, not relied on alone.
	 */
	async #failureDetail(result: { status: string; reason?: string }): Promise<string | undefined> {
		if (result.status !== "unanswered") return undefined;
		const watch = await this.harness.session().watch();
		try {
			const runFailure = (watch.value.docs["pi.live"] as { runFailure?: { reason?: string; detail?: unknown } } | undefined)?.runFailure;
			const detail = runFailure?.reason === result.reason ? runFailure?.detail : undefined;
			return typeof detail === "string" ? detail : undefined;
		} finally {
			await watch.stop();
		}
	}

	/** Pi abort(): stops the session's in-flight run, cleanly. */
	stopConversation(): Promise<boolean> {
		this.#approvals.clear();
		return this.harness.session().abort();
	}

	/** Pi reset(): starts a fresh context. Old entries stay stored behind the reset marker; messages() (getHistory) only sees what comes after it. */
	resetConversation(handoff?: string): Promise<void> {
		this.#approvals.clear();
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
		await this.#applyModelOverride();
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
				// Primed with the current view, not undefined: diffView(undefined, view) treats every
				// existing entry as new, so a connection replayed the whole conversation so far,
				// including answers from before a reset (IRIS-322). A reconnect sees only what changes
				// from here on, matching this method's own doc comment.
				let previous: ConversationView | undefined = watch.value;
				const emit = (view: ConversationView) => {
					for (const event of diffView(previous, view)) controller.enqueue(encoder.encode(formatSse(redactEvent(event, redactKnownSecrets))));
					previous = view;
				};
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

/**
 * A "done" operation's text for the API, with the same empty-answer fallback Telegram already gets
 * (IRIS-347): a run can answer with no text at all - a tool call it never followed up, or a cut-off
 * reasoning turn - and `result.text` is then `""`, not `undefined`. Left as-is, an API caller sees a bare
 * empty string with no signal that anything went wrong; this gives it the same clear notice a Telegram
 * user already gets instead.
 */
function answeredText(result: { status: string; text?: string }): string | undefined {
	if (result.status !== "done") return mask(result.text);
	const text = mask(result.text);
	return text === undefined || text === "" ? EMPTY_ANSWER_REPLY : text;
}
