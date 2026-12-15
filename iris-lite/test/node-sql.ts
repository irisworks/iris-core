import { DatabaseSync } from "node:sqlite";

/** A real SQLite database on node:sqlite, behind the same `exec` shape as a Durable Object's `ctx.storage.sql` - so SQL-touching classes can be tested in plain Node. */
export function nodeSql() {
	const db = new DatabaseSync(":memory:");
	return {
		exec: (query: string, ...bindings: unknown[]) => {
			const rows = db.prepare(query).all(...(bindings as never[])) as never[];
			return { toArray: () => rows };
		},
	};
}
