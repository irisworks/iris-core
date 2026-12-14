import { DatabaseSync } from "node:sqlite";
import { Workspace } from "@cloudflare/computer";

/** The real Workspace on node:sqlite, so file tests run in plain Node (the Worker uses the object's own SQLite). */
export function nodeWorkspace(): Workspace {
	const db = new DatabaseSync(":memory:");
	return new Workspace({
		storage: {
			sql: {
				// Runs at once, like a Durable Object's sql.exec; the cursor only hands back the rows.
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
		},
	});
}
