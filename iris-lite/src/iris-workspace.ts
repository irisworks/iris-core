import { DurableObject } from "cloudflare:workers";
import { SESSION_USER_ID_RE } from "@irisworks/iris-runtime/transport-types";
import type { Env } from "./env";
import { applyWrite, GLOBAL_MEMORY_SEED, type MemoryWriteMode } from "./memory";
import { deleteSession as runDeleteSession, finishStaleDeletes, type SessionDeleter } from "./session-delete";
import { SessionRegistry, type SessionRow, type SessionStatus, type SessionTransport } from "./session-registry";
import { SecretStore, type SetSecretOptions } from "./secret-store";

/**
 * A session row, for the RPC boundary: metadata/integrations as JSON text,
 * not parsed objects. An RPC stub's return type collapses to `never` if it
 * isn't provably structured-cloneable, and `Record<string, unknown>` (which
 * `SessionRow` uses internally, to hold arbitrary caller-supplied metadata)
 * fails that check. The caller parses the text back into an object itself.
 */
export interface SessionWire {
	id: string;
	transport: SessionTransport;
	externalKey: string | null;
	title: string | null;
	userId: string | null;
	createdAt: number;
	lastActiveAt: number;
	status: SessionStatus;
	integrations: string;
	metadata: string;
}

function toWire(row: SessionRow): SessionWire {
	return { ...row, integrations: JSON.stringify(row.integrations), metadata: JSON.stringify(row.metadata) };
}

/**
 * Exactly one per app, addressed as `env.IRIS_WORKSPACE.getByName("workspace")`.
 * RPC surface so far: settings, the global and user memory layers, the
 * session registry, and secrets. Schedules fill in the rest.
 */
export class IrisWorkspace extends DurableObject<Env> {
	readonly #sessions: SessionRegistry;
	readonly #deleter: SessionDeleter = {
		wipeConversation: (id) => this.env.IRIS_CHANNEL.getByName(id).deleteConversation(),
		cancelSchedules: () => {}, // M2.10 fills this in.
	};
	readonly #secrets: SecretStore;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		ctx.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS memory (scope TEXT NOT NULL, owner TEXT NOT NULL, content TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (scope, owner))",
		);
		// Seeds once: after this the row exists, even if the agent later empties it.
		ctx.storage.sql.exec("INSERT OR IGNORE INTO memory VALUES ('global', '', ?, ?)", GLOBAL_MEMORY_SEED, Date.now());
		this.#sessions = new SessionRegistry(ctx.storage.sql);
		this.#secrets = new SecretStore(ctx.storage.sql, env.IRIS_ENCRYPTION_KEY);
	}

	createSession(input: { id: string; transport: SessionTransport; externalKey?: string; userId?: string; title?: string; metadata?: string }): SessionWire {
		return toWire(this.#sessions.upsert({ ...input, metadata: input.metadata !== undefined ? JSON.parse(input.metadata) : undefined }));
	}

	touchSession(id: string): void {
		this.#sessions.touch(id);
	}

	/** Finishes any row a crash left `deleting` before paging - the "next wake" the delete state machine promises. */
	async listSessions(options: { limit?: number; cursor?: string }): Promise<{ sessions: SessionWire[]; nextCursor?: string }> {
		await finishStaleDeletes(this.#sessions, this.#deleter);
		const page = this.#sessions.list(options);
		return { sessions: page.sessions.map(toWire), nextCursor: page.nextCursor };
	}

	getSession(id: string): SessionWire | undefined {
		const row = this.#sessions.get(id);
		return row && toWire(row);
	}

	patchSession(id: string, patch: { title?: string; metadata?: string }): SessionWire | undefined {
		const row = this.#sessions.patch(id, { title: patch.title, metadata: patch.metadata !== undefined ? JSON.parse(patch.metadata) : undefined });
		return row && toWire(row);
	}

	/**
	 * `false` when there is no such row at all. Safe to call again on a row
	 * already `deleting` - wiping an already-empty IrisChannel is a no-op, so
	 * a crash between markDeleting and remove is harmless to retry.
	 */
	deleteSession(id: string): Promise<boolean> {
		return runDeleteSession(this.#sessions, this.#deleter, id);
	}

	hasSecret(name: string): boolean {
		return this.#secrets.has(name);
	}

	getSecret(name: string): Promise<string | undefined> {
		return this.#secrets.get(name);
	}

	setSecret(name: string, value: string, options?: SetSecretOptions): Promise<void> {
		return this.#secrets.set(name, value, options);
	}

	deleteSecret(name: string): boolean {
		return this.#secrets.delete(name);
	}

	listSecrets() {
		return this.#secrets.list();
	}

	getSetting(key: string): unknown {
		const row = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key).toArray()[0];
		return row && JSON.parse(row.value);
	}

	setSetting(key: string, value: unknown): void {
		if (value === undefined) throw new Error(`setting "${key}" needs a value`);
		this.ctx.storage.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", key, JSON.stringify(value));
	}

	/** A memory layer's text; "" when empty. `owner` is the user id for "user", "" for "global". */
	readMemory(scope: "global" | "user", owner: string): string {
		memoryOwner(scope, owner);
		const row = this.ctx.storage.sql
			.exec<{ content: string }>("SELECT content FROM memory WHERE scope = ? AND owner = ?", scope, owner)
			.toArray()[0];
		return row?.content ?? "";
	}

	/** An error message for the agent, or `undefined` on success. Sync, so appends from two chats cannot interleave. */
	writeMemory(scope: "global" | "user", owner: string, mode: MemoryWriteMode, content: string): string | undefined {
		const result = applyWrite(this.readMemory(scope, owner), mode, content);
		if ("error" in result) return result.error;
		this.ctx.storage.sql.exec(
			"INSERT OR REPLACE INTO memory (scope, owner, content, updated_at) VALUES (?, ?, ?, ?)",
			scope,
			owner,
			result.content,
			Date.now(),
		);
	}
}

function memoryOwner(scope: "global" | "user", owner: string): void {
	const valid = scope === "global" ? owner === "" : SESSION_USER_ID_RE.test(owner);
	if (!valid) throw new Error(`invalid memory owner for scope ${scope}`);
}
