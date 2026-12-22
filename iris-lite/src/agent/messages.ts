import type { EntryRecord } from "@earendil-works/pi-durable";
import { stripModelArtifacts } from "./model-artifacts";

/** Matches core's own default: a sync message waits this long before answering 504. */
export const DEFAULT_MESSAGE_TIMEOUT_MS = 120_000;

/** Short enough to never meaningfully block the caller; long enough that an already-settled operation reliably answers. */
export const OPERATION_PEEK_TIMEOUT_MS = 50;

export type OperationStatus =
	| { status: "pending" }
	| { status: "done"; text?: string }
	| { status: "error"; reason?: string; detail?: string };

/** One history entry, in core's log.jsonl shape as closely as Pi's own entries allow. */
export interface HistoryEntryWire {
	readonly date: string;
	readonly ts: string;
	readonly user: string;
	readonly text: string;
	readonly attachments: readonly never[];
	readonly isBot: boolean;
}

/**
 * Flattens pi's entries into core's log.jsonl shape. Pure, so it's unit
 * tested directly - also keeps complex pi-ai `Message` union types out of
 * the Durable Object RPC boundary, where they otherwise blow up
 * TypeScript's type-instantiation depth limit (TS2589).
 */
export function toHistory(entries: readonly EntryRecord[]): HistoryEntryWire[] {
	return entries.flatMap((entry) => {
		const messages = entry.model ?? [];
		return messages
			.filter((m) => m.role === "user" || m.role === "assistant")
			.map((m) => ({
				date: new Date((m as { timestamp: number }).timestamp).toISOString(),
				ts: String(entry.id),
				user: m.role === "assistant" ? "bot" : "user",
				text: textOf(m as { content: unknown }),
				attachments: [] as const,
				isBot: m.role === "assistant",
			}));
	});
}

function textOf(message: { content: unknown }): string {
	const content = message.content;
	if (typeof content === "string") return stripModelArtifacts(content);
	if (!Array.isArray(content)) return "";
	return stripModelArtifacts(
		content
			.filter((c): c is { type: "text"; text: string } => c?.type === "text")
			.map((c) => c.text)
			.join(""),
	);
}
