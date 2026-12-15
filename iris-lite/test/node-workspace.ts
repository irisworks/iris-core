import { DatabaseSync } from "node:sqlite";
import { Workspace } from "@cloudflare/computer";

/** A SQLite database shaped like a Durable Object's storage, so tests run the real SQL in plain Node. */
export function nodeSql(db = new DatabaseSync(":memory:")) {
	return {
		// Runs at once, like a Durable Object's sql.exec; the cursor only hands back the rows.
		sql: {
			exec: (query: string, ...bindings: unknown[]) => {
				const rows = db.prepare(query).all(...(bindings as never[])) as never[];
				return { toArray: () => rows };
			},
		},
		transactionSync: <T>(closure: () => T): T => {
			db.exec("BEGIN");
			try {
				const result = closure();
				db.exec("COMMIT");
				return result;
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		},
	};
}

/** The real Workspace on node:sqlite, so file tests run in plain Node (the Worker uses the object's own SQLite). */
export function nodeWorkspace(): Workspace {
	return new Workspace({ storage: nodeSql() });
}
