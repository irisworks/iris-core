/**
 * The `Session` record and the patch-merge rule, with no I/O: no `fs`,
 * `crypto` import or logger. Iris Lite uses them through
 * `@irisworks/iris-runtime/session-model` so its registry rows keep core's
 * shape. sessions.ts stores them in meta/sessions.json and re-exports these.
 */

export interface Session {
	sessionId: string; // UUID
	createdAt: string; // ISO timestamp

	integrations: {
		slack: {
			originChannel: string; // channel where session was created
			originThreadTs: string; // thread_ts of the originating message
			workingChannel?: string; // optional separate channel for work threads
			workingThreadTs?: string; // thread_ts of the working thread
		};
		email: {
			clientEmail?: string; // inbound email routing key
		};
	};

	metadata: Record<string, unknown>; // workspace-defined (trips, tickets, etc.)
}


/**
 * Apply a partial update to a session: `metadata` and each integration are
 * merged key by key, and `sessionId` / `createdAt` can never change.
 */
export function mergeSessionPatch(existing: Session, patch: Partial<Session>): Session {
	return {
		...existing,
		...(patch.metadata !== undefined && { metadata: { ...existing.metadata, ...patch.metadata } }),
		...(patch.integrations !== undefined && {
			integrations: {
				slack: { ...existing.integrations.slack, ...patch.integrations.slack },
				email: { ...existing.integrations.email, ...patch.integrations.email },
			},
		}),
		sessionId: existing.sessionId,
		createdAt: existing.createdAt,
	};
}
