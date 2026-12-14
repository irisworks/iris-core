import { SESSION_USER_ID_RE } from "@irisworks/iris-runtime/transport-types";

export type MemoryScope = "global" | "chat" | "user";
export type MemoryWriteMode = "append" | "replace";

export const MEMORY_CAP_BYTES = 8 * 1024; // per layer

// Seeds global memory the first time a workspace starts. Not core's data/MEMORY.md,
// which is about sub-agents and skill folders Lite does not have.
export const GLOBAL_MEMORY_SEED = `# Iris Global Memory

Notes that apply to every conversation. Add what you learn here.
`;

/** What the extension needs from storage; IrisChannel routes each scope to the right object. */
export interface MemoryBackend {
	/** `undefined` when the conversation has no such layer (a "user" layer needs a user). */
	read(scope: MemoryScope): Promise<string | undefined>;
	/** An error message for the agent, or `undefined` on success. */
	write(scope: MemoryScope, mode: MemoryWriteMode, content: string): Promise<string | undefined>;
}

const bytes = (text: string) => new TextEncoder().encode(text);

/** The new layer text, or an error telling the agent what to do. The one place the cap is enforced. */
export function applyWrite(
	current: string,
	mode: MemoryWriteMode,
	content: string,
	cap = MEMORY_CAP_BYTES,
): { content: string } | { error: string } {
	const next = mode === "append" && current.trim() ? `${current.trimEnd()}\n${content}` : content;
	const size = bytes(next).length;
	if (size > cap) {
		return { error: `Memory would be ${size} bytes but a layer holds at most ${cap}. Rewrite it shorter with action "replace".` };
	}
	return { content: next };
}

/** Prompt text for one layer; cuts a layer that is over the cap (only possible if the cap was lowered). */
export function fitToCap(text: string, cap = MEMORY_CAP_BYTES): string {
	const raw = bytes(text);
	if (raw.length <= cap) return text;
	// A cut inside a multi-byte character decodes to U+FFFD at the end; drop it.
	return `${new TextDecoder().decode(raw.slice(0, cap)).replace(/\uFFFD$/, "")}\n[truncated: over the ${cap} byte cap, rewrite it shorter with the memory tool]`;
}

/** The user layer's owner: the stored id, or "owner" for Telegram. An invalid id means no user layer, never an error. */
export function memoryUserId(transport: string | undefined, stored: string | undefined): string | undefined {
	const id = stored ?? (transport === "telegram" ? "owner" : undefined);
	return id !== undefined && SESSION_USER_ID_RE.test(id) ? id : undefined;
}
