import { DurableObject } from "cloudflare:workers";
import { SESSION_USER_ID_RE } from "@irisworks/iris-runtime/transport-types";
import type { Env } from "./env";
import { applyWrite, GLOBAL_MEMORY_SEED, type MemoryWriteMode } from "./memory";

/**
 * Exactly one per app, addressed as `env.IRIS_WORKSPACE.getByName("workspace")`.
 * RPC surface so far: settings and the global and user memory layers. The
 * session registry (M1.7), secrets (M1.6) and schedules fill in the rest.
 */
export class IrisWorkspace extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		ctx.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS memory (scope TEXT NOT NULL, owner TEXT NOT NULL, content TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (scope, owner))",
		);
		// Seeds once: after this the row exists, even if the agent later empties it.
		ctx.storage.sql.exec("INSERT OR IGNORE INTO memory VALUES ('global', '', ?, ?)", GLOBAL_MEMORY_SEED, Date.now());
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
