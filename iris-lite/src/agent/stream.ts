import type { ConversationView } from "@earendil-works/pi-durable";

/** Core's SSE event kinds, mapped from Pi's own conversation view. */
export type StreamEventKind = "thinking" | "status" | "tool" | "final" | "file";

export interface StreamEvent {
	readonly kind: StreamEventKind;
	readonly data: unknown;
}

const FILE_TOOLS = new Set(["read", "write", "edit", "ls", "grep", "delete"]);

/**
 * Diffs two conversation views (the previous watch value and the new one) into
 * core's event kinds. Pi has no event stream of its own - just a view that
 * changes - so this is a best-effort mapping, not a byte-exact replay of
 * core's own ChannelObserverEvent stream:
 *
 * - `status`: a run starts, ends, or ends without an answer (`pi.live.run`/`runFailure` appearing or clearing);
 *   a `failed` status carries `runFailure`'s own error text as `detail`, when it has one (IRIS-329).
 * - `thinking`: the in-flight answer's thinking content grows (`pi.live.generation.message`).
 * - `tool`/`file`: a tool call's slot changes (`pi.live.tools`) - a file tool (read/write/edit/ls/grep/delete) is `file`, anything else `tool`.
 * - `final`: a new assistant entry with real text is appended to the transcript (the run answered).
 *   An intermediate entry with no text (a tool call the model hasn't followed up yet) is a real new
 *   entry too, but not an answer, so it produces no `final` event.
 */
export function diffView(previous: ConversationView | undefined, next: ConversationView): StreamEvent[] {
	const events: StreamEvent[] = [];
	const prevLive = (previous?.docs["pi.live"] ?? {}) as LiveStateShape;
	const nextLive = (next.docs["pi.live"] ?? {}) as LiveStateShape;

	if (!prevLive.run && nextLive.run) events.push({ kind: "status", data: { status: "running" } });
	if (prevLive.run && !nextLive.run) {
		events.push({
			kind: "status",
			data: nextLive.runFailure
				? { status: "failed", reason: nextLive.runFailure.reason, ...(nextLive.runFailure.detail ? { detail: nextLive.runFailure.detail } : {}) }
				: { status: "idle" },
		});
	}

	const prevThinking = thinkingText(prevLive);
	const nextThinking = thinkingText(nextLive);
	if (nextThinking && nextThinking !== prevThinking) {
		events.push({ kind: "thinking", data: { delta: nextThinking.slice(prevThinking.length) } });
	}

	for (const slot of nextLive.tools ?? []) {
		const before = prevLive.tools?.find((s) => s.callId === slot.callId);
		if (before?.status === slot.status && before?.output === slot.output) continue;
		events.push({ kind: FILE_TOOLS.has(slot.name) ? "file" : "tool", data: { name: slot.name, status: slot.status, output: slot.output } });
	}

	const previousIds = new Set((previous?.entries ?? []).map((e) => e.id));
	for (const entry of next.entries) {
		if (previousIds.has(entry.id)) continue;
		if (entry.model?.some((m) => m.role === "assistant")) {
			const text = entry.model
				.filter((m) => m.role === "assistant")
				.flatMap((m) => m.content)
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("");
			// An intermediate round (a tool call the model hasn't followed up yet) is a real new
			// entry but not an answer: only a non-empty text counts as "final", matching answerText()'s
			// own convention elsewhere. A client that treats "final" as "the turn is over" would
			// otherwise stop early on this entry instead of waiting for the real one (IRIS-322).
			if (text) events.push({ kind: "final", data: { text } });
		}
	}

	return events;
}

/** Masks every string in an event's data (tool output, thinking, final text, failure reason/detail) before it is serialised, so JSON escaping cannot hide a value. */
export function redactEvent(event: StreamEvent, redact: (text: string) => string): StreamEvent {
	const walk = (v: unknown): unknown =>
		typeof v === "string" ? redact(v) : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
	return { ...event, data: walk(event.data) };
}

function thinkingText(live: LiveStateShape): string {
	const content = live.generation?.message?.content as { type?: string; thinking?: string }[] | undefined;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c): c is { type: "thinking"; thinking: string } => c?.type === "thinking")
		.map((c) => c.thinking)
		.join("");
}

/** The slice of `pi.live`'s shape this module reads. Loose on purpose - `docs` is `Record<string, JsonObject>`. */
interface LiveStateShape {
	run?: { taskId: unknown };
	runFailure?: { reason: string; detail?: string };
	generation?: { message?: { content?: unknown[] } };
	tools?: { callId: string; name: string; status: string; output?: string }[];
}

/** SSE-encodes one event, as `event: <kind>\ndata: <json>\n\n`. */
export function formatSse(event: StreamEvent): string {
	return `event: ${event.kind}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

export const SSE_PING = ":ping\n\n";
