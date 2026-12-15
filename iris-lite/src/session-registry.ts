import { SESSION_USER_ID_RE } from "@irisworks/iris-runtime/transport-types";

export type SessionTransport = "telegram" | "api";
export type SessionStatus = "active" | "deleting";

// This type stays inside IrisWorkspace - never crosses the RPC boundary
// directly. IrisWorkspace's own public methods convert to/from a JSON-text
// wire shape instead (see toWire() there): an RPC stub's return type
// collapses to `never` if it isn't provably structured-cloneable, and
// `Record<string, unknown>` (needed here for arbitrary caller-supplied
// metadata) fails that check.
export interface SessionRow {
	id: string;
	transport: SessionTransport;
	externalKey: string | null;
	title: string | null;
	userId: string | null;
	createdAt: number;
	lastActiveAt: number;
	status: SessionStatus;
	integrations: Record<string, unknown>;
	metadata: Record<string, unknown>;
}

export interface UpsertInput {
	id: string;
	transport: SessionTransport;
	externalKey?: string;
	userId?: string;
	title?: string;
	metadata?: Record<string, unknown>;
	integrations?: Record<string, unknown>;
}

export interface ListPage {
	sessions: SessionRow[];
	nextCursor?: string;
}

export const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

/** What SessionRegistry needs from storage - matches both the real Durable Object's `ctx.storage.sql` and a node:sqlite-backed fake. */
type SqlValue = string | number | null | ArrayBuffer;

interface SqlSource {
	exec<T extends Record<string, SqlValue>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}

interface RawRow extends Record<string, SqlValue> {
	id: string;
	transport: string;
	external_key: string | null;
	title: string | null;
	user_id: string | null;
	created_at: number;
	last_active_at: number;
	status: string;
	integrations: string;
	metadata: string;
}

/**
 * Every conversation's row, derived from the IrisChannel objects - never the
 * other way around. Not a framework: upsert/touch/list/get/patch/
 * markDeleting/remove, each one query. Channels call these over RPC.
 */
export class SessionRegistry {
	constructor(private readonly storage: SqlSource) {
		storage.exec(`CREATE TABLE IF NOT EXISTS sessions (
			id TEXT PRIMARY KEY,
			transport TEXT NOT NULL,
			external_key TEXT,
			title TEXT,
			user_id TEXT,
			created_at INTEGER NOT NULL,
			last_active_at INTEGER NOT NULL,
			status TEXT NOT NULL DEFAULT 'active',
			integrations TEXT NOT NULL DEFAULT '{}',
			metadata TEXT NOT NULL DEFAULT '{}',
			UNIQUE (transport, external_key)
		)`);
		// SQLite treats every NULL in a unique column as distinct, so API
		// sessions (no external_key) never collide with each other or Telegram's.
		storage.exec("CREATE INDEX IF NOT EXISTS sessions_last_active_at ON sessions (last_active_at)");
	}

	/**
	 * Ensures the row exists, touching last_active_at either way. Title,
	 * userId, metadata and integrations are only written on first creation -
	 * a repeat call (the "repair" case: a channel waking and finding its row
	 * missing or stale) never clobbers what PATCH set later.
	 */
	upsert(input: UpsertInput): SessionRow {
		if (!SESSION_ID_RE.test(input.id)) throw new Error(`invalid session id "${input.id}"`);
		if (input.userId !== undefined && !SESSION_USER_ID_RE.test(input.userId)) {
			throw new Error(`invalid userId "${input.userId}"`);
		}
		const now = Date.now();
		this.storage.exec(
			`INSERT INTO sessions (id, transport, external_key, title, user_id, created_at, last_active_at, status, integrations, metadata)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
			 ON CONFLICT (id) DO UPDATE SET last_active_at = excluded.last_active_at`,
			input.id,
			input.transport,
			input.externalKey ?? null,
			input.title ?? null,
			input.userId ?? null,
			now,
			now,
			JSON.stringify(input.integrations ?? {}),
			JSON.stringify(input.metadata ?? {}),
		);
		return this.get(input.id)!;
	}

	/** Freshens last_active_at. A no-op on a missing or deleting row - fire-and-forget, never throws. */
	touch(id: string): void {
		this.storage.exec("UPDATE sessions SET last_active_at = ? WHERE id = ? AND status = 'active'", Date.now(), id);
	}

	get(id: string): SessionRow | undefined {
		const row = this.storage.exec<RawRow>("SELECT * FROM sessions WHERE id = ?", id).toArray()[0];
		return row && toSessionRow(row);
	}

	/** One indexed page by last_active_at, newest first; id breaks ties within the same millisecond. */
	list(options: { limit?: number; cursor?: string } = {}): ListPage {
		const limit = Math.min(options.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
		const rows = options.cursor
			? this.pageAfter(decodeCursor(options.cursor), limit)
			: this.storage
					.exec<RawRow>("SELECT * FROM sessions WHERE status = 'active' ORDER BY last_active_at DESC, id DESC LIMIT ?", limit + 1)
					.toArray();
		const hasMore = rows.length > limit;
		const sessions = rows.slice(0, limit).map(toSessionRow);
		return { sessions, nextCursor: hasMore ? encodeCursor(sessions[sessions.length - 1]) : undefined };
	}

	private pageAfter(cursor: { lastActiveAt: number; id: string }, limit: number): RawRow[] {
		return this.storage
			.exec<RawRow>(
				`SELECT * FROM sessions WHERE status = 'active'
				 AND (last_active_at < ? OR (last_active_at = ? AND id < ?))
				 ORDER BY last_active_at DESC, id DESC LIMIT ?`,
				cursor.lastActiveAt,
				cursor.lastActiveAt,
				cursor.id,
				limit + 1,
			)
			.toArray();
	}

	/** title/metadata are only touched if the patch actually includes that key - an omitted key leaves the stored value untouched. metadata merges shallowly onto the existing value. */
	patch(id: string, patch: { title?: string; metadata?: Record<string, unknown> }): SessionRow | undefined {
		const existing = this.get(id);
		if (!existing) return undefined;
		const title = patch.title !== undefined ? patch.title : existing.title;
		const metadata = patch.metadata !== undefined ? { ...existing.metadata, ...patch.metadata } : existing.metadata;
		this.storage.exec("UPDATE sessions SET title = ?, metadata = ? WHERE id = ?", title, JSON.stringify(metadata), id);
		return this.get(id);
	}

	/** `false` when there is no such row at all. Idempotent on a row already `deleting`. */
	markDeleting(id: string): boolean {
		if (!this.get(id)) return false;
		this.storage.exec("UPDATE sessions SET status = 'deleting' WHERE id = ?", id);
		return true;
	}

	remove(id: string): void {
		this.storage.exec("DELETE FROM sessions WHERE id = ?", id);
	}

	/** Ids stuck mid-delete - a crash between markDeleting and remove leaves one of these behind. */
	deletingIds(): string[] {
		return this.storage.exec<{ id: string }>("SELECT id FROM sessions WHERE status = 'deleting'").toArray().map((row) => row.id);
	}
}

function toSessionRow(row: RawRow): SessionRow {
	return {
		id: row.id,
		transport: row.transport as SessionTransport,
		externalKey: row.external_key,
		title: row.title,
		userId: row.user_id,
		createdAt: row.created_at,
		lastActiveAt: row.last_active_at,
		status: row.status as SessionStatus,
		integrations: JSON.parse(row.integrations),
		metadata: JSON.parse(row.metadata),
	};
}

function encodeCursor(row: SessionRow): string {
	return btoa(`${row.lastActiveAt}:${row.id}`);
}

function decodeCursor(cursor: string): { lastActiveAt: number; id: string } {
	const decoded = atob(cursor);
	const sep = decoded.indexOf(":");
	const lastActiveAt = Number(decoded.slice(0, sep));
	if (sep < 0 || !Number.isFinite(lastActiveAt)) throw new Error("invalid cursor");
	return { lastActiveAt, id: decoded.slice(sep + 1) };
}
