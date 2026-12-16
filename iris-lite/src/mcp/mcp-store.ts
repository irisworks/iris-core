import type { SqlStorage } from "../secrets/secret-store";
import { SECRET_NAME_RE } from "../secrets/secret-crypto";

export const MCP_SERVER_NAME_RE = SECRET_NAME_RE;

export interface McpServerRow {
	name: string;
	url: string;
	/** Real header name -> the name of the secret (in the same workspace `SecretStore`) holding its value. Never a value itself. */
	headers: Readonly<Record<string, string>>;
	createdAt: string;
	updatedAt: string;
}

interface Row {
	name: string;
	url: string;
	headers: string;
	created_at: number;
	updated_at: number;
}

function toRow(row: Row): McpServerRow {
	return {
		name: row.name,
		url: row.url,
		headers: JSON.parse(row.headers),
		createdAt: new Date(row.created_at).toISOString(),
		updatedAt: new Date(row.updated_at).toISOString(),
	};
}

/** The secret name a stored header's value lives under - deterministic, so a re-PUT of the same server/header overwrites it. */
export function mcpHeaderSecretName(server: string, header: string): string {
	const safeHeader = header.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100);
	return `MCP-${server}-${safeHeader}`.slice(0, 128);
}

/**
 * MCP server configuration: `url` and, per header, the *name* of the secret holding its value. Never a header value
 * itself - that lives in the workspace's own `SecretStore`, referenced by name only.
 */
export class McpServerStore {
	#storage: SqlStorage;

	constructor(storage: SqlStorage) {
		this.#storage = storage;
		this.#storage.exec(
			"CREATE TABLE IF NOT EXISTS mcp_servers (name TEXT PRIMARY KEY, url TEXT NOT NULL, headers TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
		);
	}

	get(name: string): McpServerRow | undefined {
		const row = (this.#storage.exec("SELECT * FROM mcp_servers WHERE name = ?", name).toArray() as Row[])[0];
		return row && toRow(row);
	}

	list(): McpServerRow[] {
		return (this.#storage.exec("SELECT * FROM mcp_servers ORDER BY name").toArray() as Row[]).map(toRow);
	}

	set(name: string, url: string, headers: Readonly<Record<string, string>>): void {
		const now = Date.now();
		this.#storage.exec(
			`INSERT INTO mcp_servers (name, url, headers, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(name) DO UPDATE SET url = excluded.url, headers = excluded.headers, updated_at = excluded.updated_at`,
			name,
			url,
			JSON.stringify(headers),
			now,
			now,
		);
	}

	delete(name: string): boolean {
		return this.#storage.exec("DELETE FROM mcp_servers WHERE name = ? RETURNING name", name).toArray().length > 0;
	}
}
