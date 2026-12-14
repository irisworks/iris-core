/**
 * Pure message helpers: strip stale `<dynamic_context>` blocks, normalise
 * foreign tool-call ids, detect blank assistant turns. No imports at all (no
 * `fs`, Pi or logger), so Iris Lite can use them through
 * `@irisworks/iris-runtime/context-helpers`. context.ts re-exports them.
 */

// Per-turn user messages are prefixed with a `<dynamic_context>` block (live memory
// + MCP status, see buildDynamicContext in agent.ts) before the timestamp/username.
// log.jsonl entries never have this block, so it must be stripped before comparing
// against synced log lines or resending old turns to the LLM.
// Greedy, not lazy: the block embeds raw MEMORY.md content, which Iris herself
// writes and could plausibly contain the literal text "</dynamic_context>\n\n"
// (e.g. a memory note about this very mechanism). A lazy match would latch onto
// that embedded occurrence instead of the real closing tag. Greedy matches the
// last occurrence in the string, which is always the true closing tag since the
// block is anchored to the very start.
const DYNAMIC_CONTEXT_PREFIX_RE = /^<dynamic_context>[\s\S]*<\/dynamic_context>\n\n/;

/** Strip a leading `<dynamic_context>...</dynamic_context>` block, if present. */
export function stripDynamicContext(text: string): string {
	return text.replace(DYNAMIC_CONTEXT_PREFIX_RE, "");
}

/**
 * Strip stale `<dynamic_context>` blocks from already-persisted user messages.
 *
 * The block only reflects live memory/MCP state at the moment it was sent, so once
 * a turn is history it's just a stale, potentially-conflicting snapshot taking up
 * context space — the current turn gets a fresh one instead. Mutates in place.
 */
export function stripDynamicContextFromMessages(messages: Array<{ role: string; content?: unknown }>): void {
	for (const m of messages) {
		if (m.role !== "user" || m.content === undefined) continue;
		if (typeof m.content === "string") {
			m.content = stripDynamicContext(m.content);
		} else if (Array.isArray(m.content)) {
			for (const part of m.content) {
				if (part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part) {
					(part as { text: string }).text = stripDynamicContext((part as { text: string }).text);
				}
			}
		}
	}
}

type AnyMessage = { role: string; [k: string]: any };

/**
 * Rewrite tool-call ids on assistant messages written by a different model/API to
 * `functions.<toolName>:<n>` (the shape Kimi and other chat-completions models emit
 * natively), and update the matching `toolCallId` on tool results (#308).
 *
 * pi-ai rewrites foreign ids (e.g. OpenAI Responses `call_…|fc_…`) on replay into
 * an opaque `call_<hash>` that carries no tool name, and models that rely on the
 * id shape then emit wrong tool names / empty turns. In-memory only: returns a new
 * array, leaving persisted entries untouched. No-op unless the target model uses
 * the chat-completions API.
 */
export function normalizeForeignToolCallIds<T extends AnyMessage>(
	messages: T[],
	model: { api: string; id: string },
): T[] {
	if (model.api !== "openai-completions") return messages;
	const idMap = new Map<string, string>();
	let counter = 0;
	const out = messages.map((m) => {
		if (m.role !== "assistant" || !Array.isArray(m.content)) return m;
		if (m.api === model.api && m.model === model.id) return m;
		if (!m.content.some((c: any) => c?.type === "toolCall")) return m;
		return {
			...m,
			content: m.content.map((c: any) => {
				if (c?.type !== "toolCall" || typeof c.id !== "string") return c;
				const next = `functions.${c.name}:${counter++}`;
				idMap.set(c.id, next);
				return { ...c, id: next };
			}),
		};
	});
	if (idMap.size === 0) return messages;
	return out.map((m) =>
		m.role === "toolResult" && idMap.has(m.toolCallId) ? { ...m, toolCallId: idMap.get(m.toolCallId) } : m,
	);
}

/** True for a finished assistant turn with no text and no tool call (reasoning-only / blank). */
export function isEmptyAssistantTurn(m: AnyMessage | undefined): boolean {
	if (!m || m.role !== "assistant" || m.stopReason !== "stop" || !Array.isArray(m.content)) return false;
	return !m.content.some(
		(c: any) => c?.type === "toolCall" || (c?.type === "text" && typeof c.text === "string" && c.text.trim()),
	);
}
