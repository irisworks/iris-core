import { DatabaseSync } from "node:sqlite";
import type { SqlStorage } from "../src/secrets/secret-store";

/** `ctx.storage.sql` on `node:sqlite`, so SecretStore (and similar) tests run in plain Node with real SQL. */
export function fakeSqlStorage(): SqlStorage {
	const db = new DatabaseSync(":memory:");
	return {
		exec: (query: string, ...bindings: unknown[]) => {
			const rows = db.prepare(query).all(...(bindings as never[]));
			return { toArray: () => rows };
		},
	};
}
