/**
 * Pure helpers from the HTTP API: caller resolution, constant-time secret
 * comparison, session identity and attachment validation. No `fs`, `http`,
 * logger or Pi imports, so Iris Lite can use them through
 * `@irisworks/iris-runtime/api-helpers`. api.ts re-exports them.
 * `node:crypto` and `node:buffer` need the `nodejs_compat` flag in workerd.
 */

import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { SESSION_USER_ID_RE, type SessionUserIdentity } from "../transport/types.js";

/** The slice of an agents.json registry that caller resolution reads. */
export type TokenRegistry = Record<string, { token?: string }>;

/** Cap on a single session attachment upload. Larger than a JSON body: this route carries file bytes. */
export const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/**
 * Identifies the caller from *which token authenticated*, not from the
 * self-reported X-Iris-Caller header (IRIS-120) — a caller holding only its
 * own per-agent token can no longer claim to be another agent (or "iris").
 *
 * - Presented token matches the shared IRIS_API_TOKEN → "iris" (unrestricted).
 * - Presented token matches an agent's own `token` in agents.json → that agent.
 * - No match → null (unauthenticated).
 * - No IRIS_API_TOKEN configured at all (local loopback-only dev) → "iris",
 *   same permissive default as before per-agent tokens existed.
 */
export function resolveCaller(
	authHeader: string | undefined,
	apiToken: string,
	registry: TokenRegistry,
): string | null {
	if (!apiToken) return "iris";
	const header = authHeader ?? "";
	const prefix = /^Bearer\s+/i.exec(header);
	if (!prefix) return null;
	const presented = header.slice(prefix[0].length);
	if (!presented) return null;
	if (secretMatches(presented, apiToken)) return "iris";
	for (const [name, entry] of Object.entries(registry)) {
		if (entry.token && secretMatches(presented, entry.token)) return name;
	}
	return null;
}

/**
 * Constant-time string comparison for secrets (tokens/passwords) already held
 * in memory — not a storage hash. Pads both sides to a fixed-size buffer so
 * timingSafeEqual gets equal-length inputs without hashing the secret (a bare
 * SHA-256 of password-shaped data trips password-hashing-strength scanners,
 * and hashing buys nothing here since we never persist or index the digest).
 */
export function secretMatches(presented: string, expected: string): boolean {
	const presentedBuf = Buffer.from(presented, "utf8");
	const expectedBuf = Buffer.from(expected, "utf8");
	const size = Math.max(presentedBuf.length, expectedBuf.length, 32);
	const a = Buffer.alloc(size);
	const b = Buffer.alloc(size);
	presentedBuf.copy(a);
	expectedBuf.copy(b);
	return timingSafeEqual(a, b) && presentedBuf.length === expectedBuf.length;
}

/** Filesystem operations the attachment check needs, injected so this file stays I/O-free. */
export interface AttachmentPathOps {
	/** Workspace-relative path of the session's own dir, without a trailing slash (core: `SESSION-<id>`). */
	sessionPath: string;
	/** Join `rel` onto the session's dir and return the full path, or undefined when it escapes the dir. */
	safeJoin(rel: string): string | undefined;
	exists(fullPath: string): boolean;
}

/**
 * Validates the `attachments` array on a session message. A `local` path is a
 * handle a previous upload handed out, not a path the caller composes: the only
 * accepted values resolve inside *this* session's own channel dir, so one
 * session can't attach another session's (or a Slack channel's) files, and
 * traversal is caught by safeJoin rather than a metacharacter blacklist.
 *
 * A path that doesn't exist is rejected here rather than passed through —
 * agent.ts would report it to the model as "still downloading", which is a
 * fiction for the API path where nothing downloads in the background.
 */
export function validateSessionAttachmentsWith(
	sessionId: string,
	attachments: unknown,
	ops: AttachmentPathOps,
): { attachments: Array<{ local: string }> } | { error: string } {
	if (attachments === undefined) return { attachments: [] };
	if (!Array.isArray(attachments)) return { error: "attachments must be an array" };
	const validated: Array<{ local: string }> = [];
	for (const entry of attachments) {
		const local = (entry as { local?: unknown } | null)?.local;
		if (typeof local !== "string" || !local) return { error: "each attachment needs a string `local` path" };
		// `local` is workspace-relative (agent.ts joins it onto the workspace root),
		// so strip this session's own prefix before resolving against its dir.
		const prefix = `${ops.sessionPath}/`;
		if (!local.startsWith(prefix)) {
			return { error: `attachment '${local}' is not inside SESSION-${sessionId}` };
		}
		const fullPath = ops.safeJoin(local.slice(prefix.length));
		if (!fullPath) return { error: `attachment '${local}' escapes the session directory` };
		if (!ops.exists(fullPath)) return { error: `attachment '${local}' does not exist` };
		validated.push({ local });
	}
	return { attachments: validated };
}

/**
 * The caller identity on POST /sessions/:id/message (issue #297). `userId` is
 * optional (no identity → no per-user memory layer) but, when sent, must
 * already be path-safe: it names `<workspace>/users/<userId>/`, and silently
 * rewriting it could merge two users' memory. `userName`/`role` need a
 * `userId` — without one there is no user for them to describe.
 */
export function parseSessionIdentity(
	body: { userId?: unknown; userName?: unknown; role?: unknown },
): { identity?: SessionUserIdentity } | { error: string } {
	const { userId, userName, role } = body;
	if (userId === undefined) {
		if (userName !== undefined || role !== undefined) return { error: "userName and role require userId" };
		return {};
	}
	if (typeof userId !== "string" || !SESSION_USER_ID_RE.test(userId)) {
		return { error: "userId must be 1-128 chars of [A-Za-z0-9._@+-] and not start with '.'" };
	}
	if (userName !== undefined && (typeof userName !== "string" || !userName.trim() || userName.length > 128)) {
		return { error: "userName must be a non-empty string of at most 128 chars" };
	}
	if (role !== undefined && (typeof role !== "string" || !role.trim() || role.length > 64)) {
		return { error: "role must be a non-empty string of at most 64 chars" };
	}
	// Collapsed so a newline can't break out of its line in the `## Current User` block.
	const oneLine = (v: string | undefined) => v?.replace(/\s+/g, " ").trim();
	return { identity: { userId, userName: oneLine(userName), role: oneLine(role) } };
}
