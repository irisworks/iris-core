/** Matches core's own default: a sync message waits this long before answering 504. */
export const DEFAULT_MESSAGE_TIMEOUT_MS = 120_000;

/** Short enough to never meaningfully block the caller; long enough that an already-settled operation reliably answers. */
export const OPERATION_PEEK_TIMEOUT_MS = 50;

export type OperationStatus =
	| { status: "pending" }
	| { status: "done"; text?: string }
	| { status: "error"; reason?: string };
