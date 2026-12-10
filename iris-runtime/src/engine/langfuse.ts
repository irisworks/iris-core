/**
 * Langfuse tracing — session-correlated traces for Pupil enrichment (#133).
 *
 * Every agent run emits one Langfuse trace stamped with `sessionId`, so Pupil
 * (IRIS-97) can read a run's cost/tokens/tool calls back out of
 * `GET /api/public/sessions/:sessionId` without any other correlation key.
 *
 * Design constraints:
 * - Dependency-free: talks to the OTel ingestion API over `fetch`, no SDK.
 * - Opt-in: unconfigured (missing keys) means every entry point is a no-op.
 * - Never fails a run: all public methods swallow their own errors. Tracing is
 *   observability, not business logic — a broken Langfuse must not surface to
 *   the user or abort a turn.
 *
 * Transport: OTLP/HTTP JSON → POST /api/public/otel/v1/traces. This is the
 * path the official langfuse-js SDK uses and the only one that accepts the
 * full observation type set (TOOL, AGENT, etc.). The deprecated REST batch
 * endpoint (/api/public/ingestion) is intentionally avoided.
 */

import { createHash, randomUUID } from "crypto";
import { resolve } from "path";
import { pathToFileURL } from "url";
import { stripDynamicContext } from "./context.js";
import * as log from "./log.js";

const DEFAULT_BASE_URL = "https://cloud.langfuse.com";
const DEFAULT_TIMEOUT_MS = 5000;

export interface LangfuseConfig {
	baseUrl: string;
	publicKey: string;
	secretKey: string;
	/** Langfuse environment bucket (e.g. "production", "staging"). */
	environment?: string;
	/** Release/version tag attached to traces. */
	release?: string;
	timeoutMs: number;
	/**
	 * Whether prompt/reply/tool payloads are sent. `false` keeps names, timings,
	 * tokens, and cost but omits every input/output field — for installs that
	 * want turn telemetry without shipping conversation content, command lines,
	 * or resolved secrets to the Langfuse host.
	 */
	captureIo: boolean;
}

/** Token/cost numbers as pi-ai reports them on an assistant message. */
export interface RunUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

export interface TraceStart {
	/** The id Pupil correlates on — an Iris session UUID for SESSION- channels. */
	sessionId: string;
	channelId: string;
	name?: string;
	userId?: string;
	input?: unknown;
	model?: string;
	provider?: string;
	transportId?: string;
	tags?: string[];
	metadata?: Record<string, unknown>;
}

export interface GenerationRecord {
	name?: string;
	model?: string;
	startTime: Date;
	endTime: Date;
	input?: unknown;
	/**
	 * The turn's messages before this call, in chat format (see toChatMessage).
	 * Sent as the generation's input instead of `input`, each message already
	 * capped, so the list stays valid chat data Langfuse can render.
	 */
	messages?: ChatMessage[];
	output?: unknown;
	usage?: RunUsage;
	errorMessage?: string;
	/** Nest this generation under the tool span recorded with the same `spanKey` (a task's own model calls). */
	parentSpanKey?: string;
}

/** One message in the OpenAI-style chat shape Langfuse renders as a conversation. */
export interface ChatMessage {
	role: "user" | "assistant" | "tool";
	content: string;
	tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
	tool_call_id?: string;
}

/** Per-message cap: one large tool result must not swamp the generation's input. */
const MAX_MESSAGE_CHARS = 2000;
/**
 * Cap for a generation's own reply (its output): the old text-only output was capped
 * at the field limit, so a reply is not cut to the history cap. Kept under
 * MAX_FIELD_CHARS so the chat wrapper still fits and the reply stays a chat object.
 */
export const MAX_REPLY_CHARS = 19000;
/**
 * Most messages sent per generation (the turn's first message plus the latest
 * ones). ponytail: a fixed window; a very long turn loses its middle messages
 * in the chat view only — tool observations still carry every call in full.
 */
const MAX_TURN_MESSAGES = 40;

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
 * A pi-agent message (user, assistant, or toolResult) as a capped chat message,
 * or undefined for anything else. Assistant thinking is left out; tool calls
 * keep their name and (capped) JSON arguments. An assistant message with no text
 * and no tool calls (an error, an abort, a thinking-only stub) is undefined too.
 * `maxChars` caps the text, and the tool-call arguments share it.
 */
export function toChatMessage(message: unknown, maxChars = MAX_MESSAGE_CHARS): ChatMessage | undefined {
	try {
		const m = message as { role?: string; content?: unknown; toolCallId?: string };
		// The prompt's user message starts with a <dynamic_context> block (memory, user
		// details, MCP status); only what the user wrote belongs in the trace.
		if (m?.role === "user") return { role: "user", content: clipText(stripDynamicContext(contentText(m.content)), maxChars) };
		if (m?.role === "toolResult") {
			return { role: "tool", tool_call_id: String(m.toolCallId ?? ""), content: clipText(contentText(m.content), maxChars) };
		}
		if (m?.role === "assistant") {
			const parts = (Array.isArray(m.content) ? m.content : []).filter((part: { type?: string }) => part?.type === "toolCall");
			// The text and the calls share one budget (no per-call floor), so a reply with
			// large text plus large arguments still fits and stays a chat object.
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
		// Tracing must never break a run.
	}
	return undefined;
}

/**
 * The first message (what started the turn) plus the latest ones: at most
 * MAX_TURN_MESSAGES, and shrunk from the oldest middle message until the
 * serialized list fits MAX_FIELD_CHARS like every other payload field. Two very
 * large messages can still exceed it; recordGeneration clips that case.
 */
/**
 * Windowing can cut an assistant message from its tool results (or the reverse).
 * Drop tool messages with no preceding call and strip calls with no result, so
 * chat renderers and OpenAI-format replays always see matched tool_call_ids.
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

export function chatWindow(messages: ChatMessage[]): ChatMessage[] {
	const window =
		messages.length <= MAX_TURN_MESSAGES ? [...messages] : [messages[0], ...messages.slice(-(MAX_TURN_MESSAGES - 1))];
	while (window.length > 2 && JSON.stringify(window).length > MAX_FIELD_CHARS) window.splice(1, 1);
	return pairToolMessages(window);
}

export interface ToolRecord {
	name: string;
	/** A key (the tool call id) that other records can name as their `parentSpanKey` to nest under this span. */
	spanKey?: string;
	/** Nest this tool span under the tool span recorded with the same `spanKey` (a tool a task ran inside its isolated run). */
	parentSpanKey?: string;
	startTime: Date;
	endTime: Date;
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

type FetchImpl = typeof fetch;

// -- OTLP/HTTP JSON wire types -----------------------------------------------

interface OtelAttrValue {
	stringValue?: string;
	intValue?: string;
	doubleValue?: number;
	boolValue?: boolean;
	arrayValue?: { values: OtelAttrValue[] };
}

interface OtelAttr {
	key: string;
	value: OtelAttrValue;
}

interface OtelSpan {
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

// -- OTLP helpers ------------------------------------------------------------

/** Strip UUID hyphens → 32 lowercase hex chars for OTel traceId (16 bytes). */
function traceIdHex(uuid: string): string {
	return uuid.replace(/-/g, "");
}

/** First 16 hex chars of a stripped UUID → OTel spanId (8 bytes). */
function spanIdHex(uuid: string): string {
	return uuid.replace(/-/g, "").slice(0, 16);
}

/** Date → nanoseconds-since-epoch string (avoids Number precision loss). */
function toNano(date: Date): string {
	return (BigInt(date.getTime()) * 1_000_000n).toString();
}

function strAttr(key: string, value: string): OtelAttr {
	return { key, value: { stringValue: value } };
}

function arrAttr(key: string, values: string[]): OtelAttr {
	return { key, value: { arrayValue: { values: values.map((v) => ({ stringValue: v })) } } };
}

/**
 * Serialize a value to JSON, then wrap as a string OTel attribute.
 * Langfuse expects input/output/usage_details/cost_details as JSON strings.
 * Returns undefined if the value is undefined (so callers can skip the attr).
 */
function jsonStrAttr(key: string, value: unknown): OtelAttr | undefined {
	if (value === undefined) return undefined;
	try {
		return strAttr(key, JSON.stringify(value));
	} catch {
		return strAttr(key, '"[unserializable]"');
	}
}

// -- Payload clipping --------------------------------------------------------

/** Cap payload size — a 200k-char tool result has no business in a trace. */
const MAX_FIELD_CHARS = 20000;

function clipString(value: string): string {
	return value.length > MAX_FIELD_CHARS ? `${value.slice(0, MAX_FIELD_CHARS)}… (truncated)` : value;
}

/**
 * Cap a payload field. Strings truncate directly; anything structured is sized
 * by its serialized form, because tool arguments arrive as objects and a single
 * oversized member (a `Write` call's `content`, say) would otherwise sail past
 * the cap. Oversized structures degrade to a truncated JSON string rather than
 * being dropped — a clipped view beats none. Unserializable values (circular
 * references) are replaced with a marker.
 */
function clip(value: unknown): unknown {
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

// ---------------------------------------------------------------------------

/**
 * Strip the `SESSION-` channel prefix so the Langfuse `sessionId` is the bare
 * Iris session UUID — the same value `POST /sessions` handed the caller.
 * Non-session channels trace under their channel id, which keeps every run
 * addressable by session even when there is no session record.
 */
export function langfuseSessionId(channelId: string): string {
	return channelId.startsWith("SESSION-") ? channelId.slice("SESSION-".length) : channelId;
}

function normalizeBaseUrl(raw: string): string {
	return raw.replace(/\/+$/, "");
}

export function langfuseConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LangfuseConfig | undefined {
	if (env.LANGFUSE_ENABLED === "false" || env.LANGFUSE_ENABLED === "0") return undefined;
	const publicKey = env.LANGFUSE_PUBLIC_KEY?.trim();
	const secretKey = env.LANGFUSE_SECRET_KEY?.trim();
	if (!publicKey || !secretKey) return undefined;
	// LANGFUSE_HOST is the SDK-standard name; LANGFUSE_BASE_URL is accepted as an
	// alias because Pupil's own config reads either.
	const baseUrl = normalizeBaseUrl(env.LANGFUSE_HOST?.trim() || env.LANGFUSE_BASE_URL?.trim() || DEFAULT_BASE_URL);
	const timeout = Number(env.LANGFUSE_TIMEOUT_MS);
	return {
		baseUrl,
		publicKey,
		secretKey,
		environment: env.LANGFUSE_ENVIRONMENT?.trim() || undefined,
		release: env.LANGFUSE_RELEASE?.trim() || undefined,
		timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
		captureIo: env.LANGFUSE_CAPTURE_IO !== "false" && env.LANGFUSE_CAPTURE_IO !== "0",
	};
}

// -- Override hook (IRIS_LANGFUSE_HOOK) -----------------------------------------

/**
 * An optional module that adjusts the attributes stamped on every span of a trace,
 * so an install can rename sessions or add trace metadata without patching core.
 * It exports `attributes` (named, or on its default export).
 */
export interface LangfuseHook {
	/**
	 * Synchronous. Receives a copy of the trace start and a copy of the default
	 * attributes (`langfuse.session.id`, `langfuse.user.id`, `langfuse.environment`,
	 * `langfuse.release`, `langfuse.trace.name`). The returned entries are merged over
	 * the defaults. Only those five keys and `langfuse.trace.metadata.*` are accepted;
	 * anything else is ignored. A non-string or empty value removes that attribute,
	 * except `langfuse.session.id`, which always stays.
	 */
	attributes?(start: TraceStart, defaults: Record<string, string>): Record<string, unknown> | undefined;
}

/** The identity keys a hook may set; plus anything under `langfuse.trace.metadata.`. */
const HOOK_KEYS = new Set([
	"langfuse.session.id",
	"langfuse.user.id",
	"langfuse.environment",
	"langfuse.release",
	"langfuse.trace.name",
]);
const HOOK_METADATA_PREFIX = "langfuse.trace.metadata.";

let hook: LangfuseHook | undefined;
let hookWarned = false;

function warnHookOnce(message: string, err?: unknown): void {
	if (hookWarned) return;
	hookWarned = true;
	log.logWarning(message, err === undefined ? "" : err instanceof Error ? err.message : String(err));
}

/** How long startup waits for the hook module to import before going on without it. */
const HOOK_LOAD_TIMEOUT_MS = 5000;

/** The hook in a loaded module: a named `attributes`, a default export carrying one, or a default-exported function. */
function hookFromModule(mod: Record<string, unknown>): LangfuseHook | undefined {
	if (typeof mod.attributes === "function") return mod as LangfuseHook;
	const def = mod.default as LangfuseHook | ((...args: never[]) => unknown) | undefined;
	if (typeof def === "function") return { attributes: def as LangfuseHook["attributes"] };
	if (typeof def?.attributes === "function") return def;
	return undefined;
}

/**
 * Load the module named by IRIS_LANGFUSE_HOOK, once at startup. A missing or
 * broken module, or one that takes longer than HOOK_LOAD_TIMEOUT_MS to import
 * (a top-level await that never settles), logs one warning and leaves tracing
 * on its defaults. The CLI calls this in main.ts; a host embedding the engine
 * as a library calls it before its first run.
 */
export async function loadLangfuseHook(
	path: string | undefined = process.env.IRIS_LANGFUSE_HOOK?.trim(),
	timeoutMs = HOOK_LOAD_TIMEOUT_MS,
): Promise<void> {
	setLangfuseHook(undefined);
	if (!path) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const imported = import(pathToFileURL(resolve(path)).href);
		// A late failure after the timeout must not surface as an unhandled rejection.
		imported.catch(() => {});
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`the module did not load within ${timeoutMs}ms`)), timeoutMs);
			timer.unref?.();
		});
		const mod = (await Promise.race([imported, timeout])) as Record<string, unknown>;
		const candidate = hookFromModule(mod);
		if (!candidate) throw new Error("the module exports no attributes() function");
		setLangfuseHook(candidate);
		log.logInfo(`Langfuse hook loaded from ${path}`);
	} catch (err) {
		log.logWarning("Langfuse hook could not be loaded (tracing uses the defaults)", err instanceof Error ? err.message : String(err));
	} finally {
		clearTimeout(timer);
	}
}

/** Test seam: install (or clear) a hook directly. */
export function setLangfuseHook(next: LangfuseHook | undefined): void {
	hook = next;
	hookWarned = false;
}

interface HookResult {
	attrs: Record<string, string>;
	/** `langfuse.trace.metadata.*` keys the hook removed, so core's own root metadata drops them too. */
	removed: Set<string>;
}

/**
 * The defaults, adjusted by the hook if one is loaded. A hook that throws, or returns
 * a promise (it must be synchronous), falls back to the defaults with one warning.
 */
function applyHook(start: TraceStart, defaults: Record<string, string>, captureIo: boolean): HookResult {
	const removed = new Set<string>();
	if (!hook?.attributes) return { attrs: defaults, removed };
	try {
		// Copies, so a hook cannot change what the trace sends or the caller's objects.
		// With payload capture off the hook never sees the user's message either, so it
		// cannot route it around the capture switch.
		const startCopy: TraceStart = {
			...start,
			input: captureIo ? start.input : undefined,
			metadata: start.metadata ? { ...start.metadata } : undefined,
			tags: start.tags ? [...start.tags] : undefined,
		};
		const out = hook.attributes(startCopy, { ...defaults });
		if (out && typeof (out as { then?: unknown }).then === "function") {
			// Never leave a rejection unhandled: that would take the process down.
			(out as unknown as Promise<unknown>).then(undefined, () => {});
			warnHookOnce("Langfuse hook returned a promise; attributes() must be synchronous (tracing uses the defaults)");
			return { attrs: defaults, removed };
		}
		if (!out || typeof out !== "object") return { attrs: defaults, removed };
		const merged = { ...defaults };
		for (const [key, value] of Object.entries(out)) {
			if (!HOOK_KEYS.has(key) && !key.startsWith(HOOK_METADATA_PREFIX)) continue;
			if (typeof value === "string" && value.trim()) merged[key] = clipText(value);
			else if (key !== "langfuse.session.id") {
				delete merged[key];
				if (key.startsWith(HOOK_METADATA_PREFIX)) removed.add(key);
			}
		}
		return { attrs: merged, removed };
	} catch (err) {
		warnHookOnce("Langfuse hook threw (tracing uses the defaults)", err);
		return { attrs: defaults, removed: new Set() };
	}
}

// ---------------------------------------------------------------------------

/**
 * One in-flight run trace. Observations are buffered as OTel child spans and
 * shipped by `flush()`; the root span (representing the trace) is rebuilt on
 * each flush so the final output/stop reason land correctly (Langfuse upserts
 * by traceId).
 */
export class LangfuseTrace {
	readonly traceId = randomUUID();
	readonly sessionId: string;
	private readonly _traceIdHex: string;
	private readonly rootSpanId: string;
	private readonly startedAt = new Date();
	private readonly childSpans: OtelSpan[] = [];
	/**
	 * Session, user, environment, release, trace name and tags, stamped on EVERY span.
	 * Langfuse v4 (events-only) reads these per observation, not from the root, so a
	 * child without them is missing from session totals and session filters.
	 */
	private readonly shared: OtelAttr[];
	/** Root metadata keys the hook removed (core would otherwise still write them). */
	private readonly removedMetadata: Set<string>;
	private ended?: TraceEnd;
	/** Every child span id recorded so far, so a child naming a parent that never was recorded can be re-rooted. */
	private readonly recordedSpanIds = new Set<string>();

	constructor(
		private readonly client: LangfuseClient,
		private readonly start: TraceStart,
	) {
		const defaults: Record<string, string> = {
			"langfuse.session.id": start.sessionId,
			"langfuse.trace.name": start.name ?? "iris-run",
		};
		if (start.userId) defaults["langfuse.user.id"] = start.userId;
		if (client.config.environment) defaults["langfuse.environment"] = client.config.environment;
		if (client.config.release) defaults["langfuse.release"] = client.config.release;
		const { attrs, removed } = applyHook(start, defaults, client.config.captureIo);
		this.removedMetadata = removed;
		// What the spans carry is what the trace reports (log line, metadata), even when a hook changed it.
		this.sessionId = attrs["langfuse.session.id"] ?? start.sessionId;
		const tags = ["iris", ...(start.transportId ? [`transport:${start.transportId}`] : []), ...(start.tags ?? [])];
		this.shared = [...Object.entries(attrs).map(([key, value]) => strAttr(key, value)), arrAttr("langfuse.trace.tags", tags)];
		this._traceIdHex = traceIdHex(this.traceId);
		this.rootSpanId = spanIdHex(randomUUID());
	}

	/** Langfuse UI deep link for this trace (id-only route, resolves the project). */
	get url(): string {
		return `${this.client.config.baseUrl}/trace/${this.traceId}`;
	}

	recordGeneration(record: GenerationRecord): void {
		try {
			const attrs: OtelAttr[] = [
				strAttr("langfuse.observation.type", "generation"),
				strAttr("langfuse.observation.level", record.errorMessage ? "ERROR" : "DEFAULT"),
			];
			const model = record.model ?? this.start.model;
			if (model) attrs.push(strAttr("langfuse.observation.model.name", model));

			// Chat messages are capped per message (not as one blob), so the list stays
			// renderable; same capture switch as every other payload.
			// A window still over the cap (two huge messages) is sent clipped, like any oversized field.
			const ioInput = record.messages
				? this.client.config.captureIo
					? strAttr("langfuse.observation.input", clipString(JSON.stringify(chatWindow(record.messages))))
					: undefined
				: jsonStrAttr("langfuse.observation.input", this.io(record.input));
			if (ioInput) attrs.push(ioInput);
			const ioOutput = jsonStrAttr("langfuse.observation.output", this.io(record.output));
			if (ioOutput) attrs.push(ioOutput);

			if (record.usage) {
				attrs.push(
					strAttr(
						"langfuse.observation.usage_details",
						JSON.stringify({
							input: record.usage.input,
							output: record.usage.output,
							cache_read_input_tokens: record.usage.cacheRead,
							cache_creation_input_tokens: record.usage.cacheWrite,
							total: record.usage.input + record.usage.output + record.usage.cacheRead + record.usage.cacheWrite,
						}),
					),
				);
				attrs.push(
					strAttr(
						"langfuse.observation.cost_details",
						JSON.stringify({
							input: record.usage.cost.input + record.usage.cost.cacheRead + record.usage.cost.cacheWrite,
							output: record.usage.cost.output,
							total: record.usage.cost.total,
						}),
					),
				);
			}
			if (record.errorMessage) attrs.push(strAttr("langfuse.observation.status_message", record.errorMessage));

			this.pushChild(record.name ?? "llm-call", record.startTime, record.endTime, attrs, undefined, record.parentSpanKey);
		} catch {
			// Tracing must never break a run.
		}
	}

	recordTool(record: ToolRecord): void {
		try {
			const attrs: OtelAttr[] = [
				strAttr("langfuse.observation.type", "tool"),
				strAttr("langfuse.observation.level", record.isError ? "ERROR" : "DEFAULT"),
			];
			const ioInput = jsonStrAttr("langfuse.observation.input", this.io(record.input));
			if (ioInput) attrs.push(ioInput);
			const ioOutput = jsonStrAttr("langfuse.observation.output", this.io(record.output));
			if (ioOutput) attrs.push(ioOutput);

			this.pushChild(record.name, record.startTime, record.endTime, attrs, record.spanKey, record.parentSpanKey);
		} catch {
			// Tracing must never break a run.
		}
	}

	end(end: TraceEnd = {}): void {
		this.ended = end;
	}

	/** Ship everything buffered so far. Resolves even when Langfuse is down. */
	async flush(): Promise<void> {
		try {
			// a child naming a parent that was never recorded (a task's tool call that never ended, an aborted run)
			// hangs under the root instead of dangling
			for (const child of this.childSpans) {
				if (child.parentSpanId !== this.rootSpanId && child.parentSpanId && !this.recordedSpanIds.has(child.parentSpanId)) {
					child.parentSpanId = this.rootSpanId;
				}
			}
			const spans = [this.rootSpan(), ...this.childSpans];
			this.childSpans.length = 0;
			await this.client.send(spans);
		} catch {
			// send() already logs; nothing here may throw.
		}
	}

	private rootSpan(): OtelSpan {
		const usage = this.ended?.usage;

		const attrs: OtelAttr[] = [
			...this.shared,
			strAttr("langfuse.trace.metadata.source", "iris-runtime"),
			strAttr("langfuse.trace.metadata.channelId", this.start.channelId),
			strAttr("langfuse.trace.metadata.sessionId", this.sessionId),
		];

		if (this.start.provider) attrs.push(strAttr("langfuse.trace.metadata.provider", this.start.provider));
		if (this.start.model) attrs.push(strAttr("langfuse.trace.metadata.model", this.start.model));
		if (this.start.transportId) attrs.push(strAttr("langfuse.trace.metadata.transportId", this.start.transportId));
		if (this.ended?.stopReason) attrs.push(strAttr("langfuse.trace.metadata.stopReason", this.ended.stopReason));
		if (this.ended?.errorMessage) attrs.push(strAttr("langfuse.trace.metadata.errorMessage", this.ended.errorMessage));

		if (usage) {
			attrs.push(strAttr("langfuse.trace.metadata.totalCostUsd", String(usage.cost.total)));
			attrs.push(strAttr("langfuse.trace.metadata.inputTokens", String(usage.input)));
			attrs.push(strAttr("langfuse.trace.metadata.outputTokens", String(usage.output)));
			attrs.push(strAttr("langfuse.trace.metadata.cacheReadTokens", String(usage.cacheRead)));
			attrs.push(strAttr("langfuse.trace.metadata.cacheWriteTokens", String(usage.cacheWrite)));
		}

		for (const [k, v] of Object.entries(this.start.metadata ?? {})) {
			if (v !== undefined && v !== null) attrs.push(strAttr(`langfuse.trace.metadata.${k}`, String(v)));
		}
		for (const [k, v] of Object.entries(this.ended?.metadata ?? {})) {
			if (v !== undefined && v !== null) attrs.push(strAttr(`langfuse.trace.metadata.${k}`, String(v)));
		}

		// The turn's message and reply, as both trace-level fields (older servers) and
		// observation-level ones (v4 reads input/output per observation only).
		const input = this.io(this.start.input);
		const output = this.io(this.ended?.output);
		for (const attr of [
			jsonStrAttr("langfuse.trace.input", input),
			jsonStrAttr("langfuse.trace.output", output),
			jsonStrAttr("langfuse.observation.input", input),
			jsonStrAttr("langfuse.observation.output", output),
		]) {
			if (attr) attrs.push(attr);
		}

		return {
			traceId: this._traceIdHex,
			spanId: this.rootSpanId,
			name: this.start.name ?? "iris-run",
			kind: 1,
			startTimeUnixNano: toNano(this.startedAt),
			endTimeUnixNano: toNano(new Date()),
			attributes: this.withoutSharedDuplicates(attrs).filter((a) => !this.removedMetadata.has(a.key)),
			status: {},
		};
	}

	/**
	 * Keep the first occurrence of every key that the shared list also sets. The shared
	 * list leads `attrs`, so a value the hook chose (e.g. a `langfuse.trace.metadata.*`
	 * key core also writes on the root) wins instead of being sent twice.
	 */
	private withoutSharedDuplicates(attrs: OtelAttr[]): OtelAttr[] {
		const sharedKeys = new Set(this.shared.map((a) => a.key));
		const seen = new Set<string>();
		return attrs.filter((a) => {
			if (!sharedKeys.has(a.key)) return true;
			if (seen.has(a.key)) return false;
			seen.add(a.key);
			return true;
		});
	}

	/**
	 * Every payload field is attached through here, so `LANGFUSE_CAPTURE_IO=false`
	 * drops prompts, replies, and tool arguments/results at a single choke point.
	 */
	private io(value: unknown): unknown {
		return this.client.config.captureIo ? clip(value) : undefined;
	}

	/** Stable span id for a caller-chosen key, so a child can name its parent before that parent is recorded. */
	private spanIdForKey(key: string): string {
		return createHash("sha256").update(`${this.traceId}:${key}`).digest("hex").slice(0, 16);
	}

	private pushChild(name: string, startTime: Date, endTime: Date, attributes: OtelAttr[], spanKey?: string, parentSpanKey?: string): void {
		const spanId = spanKey ? this.spanIdForKey(spanKey) : spanIdHex(randomUUID());
		this.recordedSpanIds.add(spanId);
		this.childSpans.push({
			traceId: this._traceIdHex,
			spanId,
			parentSpanId: parentSpanKey ? this.spanIdForKey(parentSpanKey) : this.rootSpanId,
			name,
			kind: 1,
			startTimeUnixNano: toNano(startTime),
			endTimeUnixNano: toNano(endTime),
			attributes: [...attributes, ...this.shared],
			status: {},
		});
	}
}

/**
 * Per-request body budget. The ingestion endpoint caps request size server-side,
 * so a turn with many tool calls has to be split — otherwise the single request
 * carrying the whole trace is rejected and nothing at all is recorded.
 */
const MAX_BATCH_BYTES = 2_500_000;

/**
 * Split spans into sub-budget chunks. The root span leads the batch so it
 * always lands in the first chunk. A span larger than the budget on its own
 * still ships alone — the server may reject that one, but it no longer takes
 * the rest of the trace with it.
 */
function chunkSpans(spans: OtelSpan[]): OtelSpan[][] {
	const chunks: OtelSpan[][] = [];
	let current: OtelSpan[] = [];
	let bytes = 0;
	for (const span of spans) {
		let size: number;
		try {
			size = Buffer.byteLength(JSON.stringify(span));
		} catch {
			continue; // unserializable span — skipping it beats failing the batch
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

/** Thin OTel ingestion client. Failures are logged once per streak, never thrown. */
export class LangfuseClient {
	private failureStreak = 0;

	constructor(
		readonly config: LangfuseConfig,
		private readonly fetchImpl: FetchImpl = fetch,
	) {}

	startTrace(start: TraceStart): LangfuseTrace {
		return new LangfuseTrace(this, start);
	}

	/**
	 * Ship a batch of spans, split across as many requests as the size cap needs.
	 */
	async send(spans: OtelSpan[]): Promise<void> {
		for (const chunk of chunkSpans(spans)) {
			await this.post(chunk);
		}
	}

	private async post(spans: OtelSpan[]): Promise<void> {
		if (spans.length === 0) return;
		const auth = Buffer.from(`${this.config.publicKey}:${this.config.secretKey}`).toString("base64");
		const resourceAttrs: OtelAttr[] = [strAttr("service.name", "iris-runtime")];
		if (this.config.environment) resourceAttrs.push(strAttr("langfuse.environment", this.config.environment));
		if (this.config.release) resourceAttrs.push(strAttr("langfuse.release", this.config.release));

		const body = {
			resourceSpans: [
				{
					resource: { attributes: resourceAttrs },
					scopeSpans: [{ scope: { name: "iris-runtime" }, spans }],
				},
			],
		};
		try {
			const res = await this.fetchImpl(`${this.config.baseUrl}/api/public/otel/v1/traces`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Basic ${auth}`,
				},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(this.config.timeoutMs),
			});
			if (!res.ok) {
				this.noteFailure(`HTTP ${res.status}`);
				return;
			}
			this.failureStreak = 0;
		} catch (err) {
			this.noteFailure(err instanceof Error ? err.message : String(err));
		}
	}

	/** Warn on the first failure of a streak only — a dead Langfuse shouldn't spam logs. */
	private noteFailure(reason: string): void {
		this.failureStreak++;
		if (this.failureStreak === 1) {
			log.logWarning("Langfuse ingestion failed (tracing only, run unaffected)", reason);
		}
	}
}

let cached: LangfuseClient | null | undefined;

/**
 * Process-wide client built from env on first use. Returns undefined when
 * Langfuse isn't configured, which makes every call site a cheap no-op.
 */
export function getLangfuseClient(): LangfuseClient | undefined {
	if (cached === undefined) {
		const config = langfuseConfigFromEnv();
		cached = config ? new LangfuseClient(config) : null;
		if (config) {
			log.logInfo(`Langfuse tracing enabled → ${config.baseUrl}${config.captureIo ? "" : " (payload capture off)"}`);
		}
	}
	return cached ?? undefined;
}

/** Test seam: force a client (or clear the cache with `undefined`). */
export function setLangfuseClient(client: LangfuseClient | null | undefined): void {
	cached = client === undefined ? undefined : client;
}
