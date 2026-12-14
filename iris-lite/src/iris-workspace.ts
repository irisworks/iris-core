import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

/**
 * Exactly one per app, addressed as `env.IRIS_WORKSPACE.getByName("workspace")`.
 * RPC surface so far: settings. The session registry (M1.7), secrets (M1.6)
 * and schedules fill in the rest.
 */
export class IrisWorkspace extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
	}

	getSetting(key: string): unknown {
		const row = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key).toArray()[0];
		return row && JSON.parse(row.value);
	}

	setSetting(key: string, value: unknown): void {
		if (value === undefined) throw new Error(`setting "${key}" needs a value`);
		this.ctx.storage.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", key, JSON.stringify(value));
	}
}
