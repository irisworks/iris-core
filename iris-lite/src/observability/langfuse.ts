/**
 * Langfuse tracing for Lite: a port of core's `iris-runtime/src/engine/langfuse.ts`, so the
 * traces have the same shape and existing dashboards (and Pupil) keep working.
 *
 * - No SDK: it talks OTLP/HTTP JSON to `/api/public/otel/v1/traces` over `fetch`. That is the only
 *   endpoint that accepts every observation type (TOOL included); the legacy ingestion endpoint
 *   silently drops them.
 * - Opt-in: without the keys there is no client, and every call site does nothing.
 * - Never fails a turn: sending swallows its own errors.
 *
 * Left out of the port: the `IRIS_LANGFUSE_HOOK` module loader (it needs `import()` of a file path,
 * which a Worker cannot do), the process-wide client cache, and the nested-span keys for a task's own
 * model calls (Lite has no tasks).
 */

const DEFAULT_BASE_URL = "https://cloud.langfuse.com";
const DEFAULT_TIMEOUT_MS = 5000;

export interface LangfuseConfig {
	baseUrl: string;
	publicKey: string;
	secretKey: string;
	/** Langfuse environment bucket (for example "production"). */
	environment?: string;
	/** Release tag attached to traces. */
	release?: string;
	timeoutMs: number;
	/** `false` keeps names, timings, tokens and cost but sends no prompt, reply or tool payload. */
	captureIo: boolean;
}

/** The Worker variables that configure Langfuse, with core's names. */
export interface LangfuseEnv {
	LANGFUSE_PUBLIC_KEY?: string;
	LANGFUSE_SECRET_KEY?: string;
	LANGFUSE_HOST?: string;
	LANGFUSE_BASE_URL?: string; // alias of LANGFUSE_HOST, which Pupil's own config also accepts
	LANGFUSE_ENABLED?: string;
	LANGFUSE_ENVIRONMENT?: string;
	LANGFUSE_RELEASE?: string;
	LANGFUSE_TIMEOUT_MS?: string;
	LANGFUSE_CAPTURE_IO?: string;
}

/** The config, or `undefined` (tracing off) when the keys are missing or `LANGFUSE_ENABLED` is false. */
export function langfuseConfig(env: LangfuseEnv): LangfuseConfig | undefined {
	if (env.LANGFUSE_ENABLED === "false" || env.LANGFUSE_ENABLED === "0") return undefined;
	const publicKey = env.LANGFUSE_PUBLIC_KEY?.trim();
	const secretKey = env.LANGFUSE_SECRET_KEY?.trim();
	if (!publicKey || !secretKey) return undefined;
	const timeout = Number(env.LANGFUSE_TIMEOUT_MS);
	return {
		baseUrl: (env.LANGFUSE_HOST?.trim() || env.LANGFUSE_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, ""),
		publicKey,
		secretKey,
		environment: env.LANGFUSE_ENVIRONMENT?.trim() || undefined,
		release: env.LANGFUSE_RELEASE?.trim() || undefined,
		timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
		captureIo: env.LANGFUSE_CAPTURE_IO !== "false" && env.LANGFUSE_CAPTURE_IO !== "0",
	};
}

/** Token and cost numbers as pi-ai reports them on an assistant message. */
export interface RunUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

// -- Chat messages: the generation's input, in the shape Langfuse renders as a conversation ----------

/** One message in the OpenAI-style chat shape. */
export interface ChatMessage {
	role: "user" | "assistant" | "tool";
	content: string;
	tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
	tool_call_id?: string;
}

/** Per-message cap: one large tool result must not swamp the generation's input. */
const MAX_MESSAGE_CHARS = 2000;
/** Cap for a generation's own reply; under MAX_FIELD_CHARS so the chat wrapper still fits. */
export const MAX_REPLY_CHARS = 19000;
/** Most messages sent per generation: the turn's first message plus the latest ones. */
const MAX_TURN_MESSAGES = 40;
/** Cap for any payload field: a 200k-character tool result has no business in a trace. */
const MAX_FIELD_CHARS = 20000;

function clipText(value: string, max = MAX_MESSAGE_CHARS): string {
	return value.length > max ? `${value.slice(0, max)}… (truncated)` : value;
}

/** Text parts of a pi-ai content value (a string or a list of parts); images become a marker. */
function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			if (part?.type === "text") return String(part.text ?? "");
			if (part?.type === "image") return "[image]";
			return ""; // thinking and tool calls are not message text
		})
		.filter(Boolean)
		.join("\n");
}

/**
 * A pi message (user, assistant or toolResult) as a capped chat message, or undefined for anything
 * else. Assistant thinking is left out; tool calls keep their name and (capped) JSON arguments. An
 * assistant message with no text and no tool calls (an error, an abort) is undefined too.
 */
export function toChatMessage(message: unknown, maxChars = MAX_MESSAGE_CHARS): ChatMessage | undefined {
	try {
		const m = message as { role?: string; content?: unknown; toolCallId?: string };
		if (m?.role === "user") return { role: "user", content: clipText(contentText(m.content), maxChars) };
		if (m?.role === "toolResult") {
			return { role: "tool", tool_call_id: String(m.toolCallId ?? ""), content: clipText(contentText(m.content), maxChars) };
		}
		if (m?.role === "assistant") {
			const parts = (Array.isArray(m.content) ? m.content : []).filter((part: { type?: string }) => part?.type === "toolCall");
			// The text and the calls share one budget, so a long reply with long arguments still fits.
			const text = clipText(contentText(m.content), maxChars);
			const argsCap = Math.floor(Math.max(maxChars - text.length, 0) / Math.max(parts.length, 1));
			const calls = parts.map((part: { id?: string; name?: string; arguments?: unknown }) => {
				const args = JSON.stringify(part.arguments ?? {});
				return {
					id: clipText(String(part.id ?? ""), 100),
					type: "function" as const,
					function: {
						name: clipText(String(part.name ?? ""), 100),
						arguments: args.length > argsCap ? `${args.slice(0, argsCap)}… (truncated)` : args,
					},
				};
			});
			if (!text && !calls.length) return undefined;
			const chat: ChatMessage = { role: "assistant", content: text };
			if (calls.length) chat.tool_calls = calls;
			return chat;
		}
	} catch {
		// Tracing must never break a turn.
	}
	return undefined;
}

/**
 * Windowing can cut an assistant message from its tool results (or the reverse). Drop tool messages
 * with no preceding call and strip calls with no result, so renderers always see matched ids.
 */
function pairToolMessages(messages: ChatMessage[]): ChatMessage[] {
	const answered = new Set(messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id));
	const called = new Set<string>();
	const out: ChatMessage[] = [];
	for (const m of messages) {
		if (m.role === "assistant" && m.tool_calls) {
			const calls = m.tool_calls.filter((c) => answered.has(c.id));
			for (const c of calls) called.add(c.id);
			const { tool_calls: _drop, ...rest } = m;
			out.push(calls.length ? { ...rest, tool_calls: calls } : rest);
		} else if (m.role === "tool" && !called.has(m.tool_call_id ?? "")) {
			continue;
		} else out.push(m);
	}
	return out;
}

/** The first message plus the latest ones, at most MAX_TURN_MESSAGES and small enough to fit one field. */
export function chatWindow(messages: ChatMessage[]): ChatMessage[] {
	const window = messages.length <= MAX_TURN_MESSAGES ? [...messages] : [messages[0], ...messages.slice(-(MAX_TURN_MESSAGES - 1))];
	while (window.length > 2 && JSON.stringify(window).length > MAX_FIELD_CHARS) window.splice(1, 1);
	return pairToolMessages(window);
}

// -- OTLP/HTTP JSON wire types and helpers ------------------------------------------------------

interface OtelAttrValue {
	stringValue?: string;
	arrayValue?: { values: OtelAttrValue[] };
}

export interface OtelAttr {
	key: string;
	value: OtelAttrValue;
}

export interface OtelSpan {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	name: string;
	kind: number;
	startTimeUnixNano: string;
	endTimeUnixNano: string;
	attributes: OtelAttr[];
	status: Record<string, unknown>;
}

/** UUID without hyphens: 32 hex characters, an OTel trace id. */
export const traceIdHex = (uuid: string) => uuid.replace(/-/g, "");

/** First 16 hex characters of a UUID: an OTel span id. */
export const spanIdHex = (uuid: string) => uuid.replace(/-/g, "").slice(0, 16);

/** Milliseconds since the epoch as nanoseconds, as a string to keep the precision. A bad time becomes "now": BigInt would throw. */
export const toNano = (ms: number) => (BigInt(Math.round(Number.isFinite(ms) ? ms : Date.now())) * 1_000_000n).toString();

export const strAttr = (key: string, value: string): OtelAttr => ({ key, value: { stringValue: value } });

export const arrAttr = (key: string, values: string[]): OtelAttr => ({
	key,
	value: { arrayValue: { values: values.map((v) => ({ stringValue: v })) } },
});

/** Langfuse wants input, output, usage and cost as JSON strings. `undefined` means no attribute. */
export function jsonStrAttr(key: string, value: unknown): OtelAttr | undefined {
	if (value === undefined) return undefined;
	try {
		return strAttr(key, JSON.stringify(value));
	} catch {
		return strAttr(key, '"[unserializable]"');
	}
}

export function clipString(value: string): string {
	return value.length > MAX_FIELD_CHARS ? `${value.slice(0, MAX_FIELD_CHARS)}… (truncated)` : value;
}

/**
 * Cap a payload field. A structure is sized by its serialized form (one huge member, such as a
 * `write` call's `content`, would otherwise pass), and an oversized one becomes a truncated JSON
 * string: a clipped view beats none.
 */
export function clip(value: unknown): unknown {
	if (typeof value === "string") return clipString(value);
	if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return value;
	let serialized: string;
	try {
		serialized = JSON.stringify(value) ?? "";
	} catch {
		return "[unserializable]";
	}
	return serialized.length > MAX_FIELD_CHARS ? clipString(serialized) : value;
}

// -- The ingestion client -----------------------------------------------------------------------

/**
 * Per-request body budget. The endpoint caps request size, so a turn with many tool calls is split;
 * otherwise one oversized request would be rejected and nothing recorded.
 */
const MAX_BATCH_BYTES = 2_500_000;

/**
 * Split spans into requests under the budget. The root span leads, so it lands in the first one. A
 * span over the budget on its own still ships alone, so it cannot take the rest of the trace with it.
 */
export function chunkSpans(spans: OtelSpan[]): OtelSpan[][] {
	const chunks: OtelSpan[][] = [];
	let current: OtelSpan[] = [];
	let bytes = 0;
	for (const span of spans) {
		let size: number;
		try {
			size = new TextEncoder().encode(JSON.stringify(span)).length;
		} catch {
			continue; // an unserializable span: skipping it beats failing the batch
		}
		if (current.length > 0 && bytes + size > MAX_BATCH_BYTES) {
			chunks.push(current);
			current = [];
			bytes = 0;
		}
		current.push(span);
		bytes += size;
	}
	if (current.length > 0) chunks.push(current);
	return chunks;
}

/** Thin OTLP ingestion client. A failure is logged once per streak and never thrown. */
export class LangfuseClient {
	#failureStreak = 0;

	constructor(
		readonly config: LangfuseConfig,
		// Only a test passes this. The default is looked up when used: a `fetch` kept on the object and called as
		// `this.fetchImpl(...)` throws "Illegal invocation" in a Worker.
		private readonly fetchImpl?: typeof fetch,
	) {}

	startTrace(start: TraceStart): LangfuseTrace {
		return new LangfuseTrace(this, start);
	}

	/** Ships spans, split across as many requests as the size cap needs. */
	async send(spans: OtelSpan[]): Promise<void> {
		for (const chunk of chunkSpans(spans)) await this.#post(chunk);
	}

	async #post(spans: OtelSpan[]): Promise<void> {
		const resourceAttrs = [strAttr("service.name", "iris-runtime")];
		if (this.config.environment) resourceAttrs.push(strAttr("langfuse.environment", this.config.environment));
		if (this.config.release) resourceAttrs.push(strAttr("langfuse.release", this.config.release));
		const body = { resourceSpans: [{ resource: { attributes: resourceAttrs }, scopeSpans: [{ scope: { name: "iris-runtime" }, spans }] }] };
		try {
			const response = await (this.fetchImpl ?? fetch)(`${this.config.baseUrl}/api/public/otel/v1/traces`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Basic ${btoa(`${this.config.publicKey}:${this.config.secretKey}`)}`,
				},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(this.config.timeoutMs),
			});
			if (!response.ok) return this.#noteFailure(`HTTP ${response.status}`);
			this.#failureStreak = 0;
		} catch (error) {
			this.#noteFailure(error instanceof Error ? error.message : String(error));
		}
	}

	/** Warns on the first failure of a streak only: a dead Langfuse should not flood the logs. */
	#noteFailure(reason: string): void {
		this.#failureStreak++;
		if (this.#failureStreak === 1) console.warn(`Langfuse ingestion failed (tracing only, turn unaffected): ${reason}`);
	}
}

// -- One trace per turn -------------------------------------------------------------------------

export interface TraceStart {
	/** The id Pupil correlates on: the conversation's name. */
	sessionId: string;
	channelId: string;
	name?: string;
	userId?: string;
	/** The user's message that started the turn. */
	input?: unknown;
	model?: string;
	provider?: string;
	transportId?: string;
	tags?: string[];
	metadata?: Record<string, unknown>;
}

/** One model call. Times are milliseconds since the epoch. */
export interface GenerationRecord {
	name?: string;
	model?: string;
	startTime: number;
	endTime: number;
	/** The turn's messages before this call, in chat format; sent as the generation's input. */
	messages?: ChatMessage[];
	output?: unknown;
	usage?: RunUsage;
	errorMessage?: string;
}

export interface ToolRecord {
	name: string;
	startTime: number;
	endTime: number;
	input?: unknown;
	output?: unknown;
	isError?: boolean;
}

export interface TraceEnd {
	output?: unknown;
	stopReason?: string;
	errorMessage?: string;
	usage?: RunUsage;
	metadata?: Record<string, unknown>;
}

/**
 * One turn's trace. Observations are buffered as OTLP child spans and shipped by `flush()`. The root
 * span, which stands for the trace, is rebuilt on each flush so the final output and totals land
 * (Langfuse upserts by trace id).
 */
export class LangfuseTrace {
	readonly traceId = crypto.randomUUID();
	readonly sessionId: string;
	readonly #traceIdHex = traceIdHex(this.traceId);
	readonly #rootSpanId = spanIdHex(crypto.randomUUID());
	readonly #startedAt = Date.now();
	readonly #children: OtelSpan[] = [];
	/**
	 * Session, user, environment, release, name and tags, stamped on EVERY span: Langfuse v4 reads them
	 * per observation, so a child without them is missing from session totals and filters.
	 */
	readonly #shared: OtelAttr[];
	#ended?: TraceEnd;

	constructor(
		private readonly client: LangfuseClient,
		private readonly start: TraceStart,
	) {
		this.sessionId = start.sessionId;
		const shared = [strAttr("langfuse.session.id", start.sessionId), strAttr("langfuse.trace.name", start.name ?? "iris-turn")];
		if (start.userId) shared.push(strAttr("langfuse.user.id", start.userId));
		if (client.config.environment) shared.push(strAttr("langfuse.environment", client.config.environment));
		if (client.config.release) shared.push(strAttr("langfuse.release", client.config.release));
		const tags = ["iris", ...(start.transportId ? [`transport:${start.transportId}`] : []), ...(start.tags ?? [])];
		this.#shared = [...shared, arrAttr("langfuse.trace.tags", tags)];
	}

	recordGeneration(record: GenerationRecord): void {
		try {
			const attrs = [
				strAttr("langfuse.observation.type", "generation"),
				strAttr("langfuse.observation.level", record.errorMessage ? "ERROR" : "DEFAULT"),
			];
			const model = record.model ?? this.start.model;
			if (model) attrs.push(strAttr("langfuse.observation.model.name", model));
			// Messages are capped one by one (not as one blob) so the list stays renderable; same capture switch as every payload.
			const input = record.messages && this.client.config.captureIo ? strAttr("langfuse.observation.input", clipString(JSON.stringify(chatWindow(record.messages)))) : undefined;
			for (const attr of [input, jsonStrAttr("langfuse.observation.output", this.#io(record.output))]) if (attr) attrs.push(attr);
			if (record.usage) {
				const { usage } = record;
				const total = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
				attrs.push(
					strAttr(
						"langfuse.observation.usage_details",
						JSON.stringify({ input: usage.input, output: usage.output, cache_read_input_tokens: usage.cacheRead, cache_creation_input_tokens: usage.cacheWrite, total }),
					),
					strAttr(
						"langfuse.observation.cost_details",
						JSON.stringify({ input: usage.cost.input + usage.cost.cacheRead + usage.cost.cacheWrite, output: usage.cost.output, total: usage.cost.total }),
					),
				);
			}
			if (record.errorMessage) attrs.push(strAttr("langfuse.observation.status_message", record.errorMessage));
			this.#push(record.name ?? "llm-call", record.startTime, record.endTime, attrs);
		} catch {
			// Tracing must never break a turn.
		}
	}

	recordTool(record: ToolRecord): void {
		try {
			const attrs = [strAttr("langfuse.observation.type", "tool"), strAttr("langfuse.observation.level", record.isError ? "ERROR" : "DEFAULT")];
			for (const attr of [jsonStrAttr("langfuse.observation.input", this.#io(record.input)), jsonStrAttr("langfuse.observation.output", this.#io(record.output))]) {
				if (attr) attrs.push(attr);
			}
			this.#push(record.name, record.startTime, record.endTime, attrs);
		} catch {
			// Tracing must never break a turn.
		}
	}

	end(end: TraceEnd = {}): void {
		this.#ended = end;
	}

	/** Ships everything buffered so far. Resolves even when Langfuse is down. */
	async flush(): Promise<void> {
		try {
			const spans = [this.#rootSpan(), ...this.#children];
			this.#children.length = 0;
			await this.client.send(spans);
		} catch {
			// send() already logs; nothing here may throw.
		}
	}

	#rootSpan(): OtelSpan {
		const { start } = this;
		const ended = this.#ended;
		const meta = (key: string, value: unknown) => (value === undefined || value === null ? [] : [strAttr(`langfuse.trace.metadata.${key}`, String(value))]);
		const attrs: OtelAttr[] = [
			...this.#shared,
			strAttr("langfuse.trace.metadata.source", "iris-runtime"),
			...meta("channelId", start.channelId),
			...meta("sessionId", this.sessionId),
			...meta("provider", start.provider),
			...meta("model", start.model),
			...meta("transportId", start.transportId),
			...meta("stopReason", ended?.stopReason),
			...meta("errorMessage", ended?.errorMessage),
			...(ended?.usage
				? [
						...meta("totalCostUsd", ended.usage.cost.total),
						...meta("inputTokens", ended.usage.input),
						...meta("outputTokens", ended.usage.output),
						...meta("cacheReadTokens", ended.usage.cacheRead),
						...meta("cacheWriteTokens", ended.usage.cacheWrite),
					]
				: []),
			...Object.entries(start.metadata ?? {}).flatMap(([key, value]) => meta(key, value)),
			...Object.entries(ended?.metadata ?? {}).flatMap(([key, value]) => meta(key, value)),
		];
		// The turn's message and reply, as trace-level fields (older servers) and observation-level ones (v4 reads those only).
		const input = this.#io(start.input);
		const output = this.#io(ended?.output);
		for (const attr of [
			jsonStrAttr("langfuse.trace.input", input),
			jsonStrAttr("langfuse.trace.output", output),
			jsonStrAttr("langfuse.observation.input", input),
			jsonStrAttr("langfuse.observation.output", output),
		]) {
			if (attr) attrs.push(attr);
		}
		return {
			traceId: this.#traceIdHex,
			spanId: this.#rootSpanId,
			name: start.name ?? "iris-turn",
			kind: 1,
			startTimeUnixNano: toNano(this.#startedAt),
			endTimeUnixNano: toNano(Date.now()),
			attributes: attrs,
			status: {},
		};
	}

	/** Every payload field goes through here, so `LANGFUSE_CAPTURE_IO=false` drops them all in one place. */
	#io(value: unknown): unknown {
		return this.client.config.captureIo ? clip(value) : undefined;
	}

	#push(name: string, startTime: number, endTime: number, attributes: OtelAttr[]): void {
		this.#children.push({
			traceId: this.#traceIdHex,
			spanId: spanIdHex(crypto.randomUUID()),
			parentSpanId: this.#rootSpanId,
			name,
			kind: 1,
			startTimeUnixNano: toNano(startTime),
			endTimeUnixNano: toNano(endTime),
			attributes: [...attributes, ...this.#shared],
			status: {},
		});
	}
}
