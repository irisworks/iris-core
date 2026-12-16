import { decrypt, encrypt, importKey, SECRET_NAME_RE } from "./secret-crypto";

export type SecretSource = "api" | "drop" | "cli" | "import";

export interface SecretMeta {
	createdAt: string;
	updatedAt: string;
	source: SecretSource;
	proxyOnly: boolean;
	agentReadable: boolean;
}

export interface SetSecretOptions {
	source?: SecretSource;
	proxyOnly?: boolean;
	agentReadable?: boolean;
}

/** What `IrisWorkspace`'s `ctx.storage.sql` already looks like. Not generic, like `test/node-workspace.ts`'s own fake - a real `exec<T>` and a loose fake's don't structurally unify. */
export interface SqlStorage {
	exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] };
}

interface Row {
	name: string;
	iv: string;
	ciphertext: string;
	created_at: number;
	updated_at: number;
	source: SecretSource;
	proxy_only: number;
	agent_readable: number;
}

/**
 * Encrypted user secrets, in core's row shape (`source`, `proxyOnly`,
 * `agentReadable`, timestamps). WebCrypto AES-GCM, keyed from
 * `IRIS_ENCRYPTION_KEY`; the auth tag is part of the ciphertext, so there is
 * no separate `tag` column. `proxyOnly`/`agentReadable` enforcement is M2.6/
 * M2.9's job - this class only stores and surfaces the flags.
 */
export class SecretStore {
	#storage: SqlStorage;
	#encryptionKey: string;
	#keyPromise: Promise<CryptoKey> | undefined;
	#warned = false;

	constructor(storage: SqlStorage, encryptionKey: string) {
		this.#storage = storage;
		this.#encryptionKey = encryptionKey;
		this.#storage.exec(
			"CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, iv TEXT NOT NULL, ciphertext TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, source TEXT NOT NULL, proxy_only INTEGER NOT NULL, agent_readable INTEGER NOT NULL)",
		);
	}

	#key(): Promise<CryptoKey> {
		return (this.#keyPromise ??= importKey(this.#encryptionKey));
	}

	has(name: string): boolean {
		return this.#row(name) !== undefined;
	}

	/** Metadata only - never the value, the iv or the ciphertext. */
	meta(name: string): SecretMeta | undefined {
		const row = this.#row(name);
		return row && rowToMeta(row);
	}

	/** `undefined` on a wrong key, a tampered ciphertext, or a name that does not exist - never throws. */
	async get(name: string): Promise<string | undefined> {
		const row = this.#row(name);
		if (!row) return undefined;
		return decrypt(await this.#key(), name, row.iv, row.ciphertext);
	}

	/** Throws on an invalid name. Preserves `createdAt` on overwrite; bumps `updatedAt`. */
	async set(name: string, value: string, options: SetSecretOptions = {}): Promise<void> {
		if (!SECRET_NAME_RE.test(name)) throw new Error(`invalid secret name: ${name}`);
		const { iv, ciphertext } = await encrypt(await this.#key(), name, value);
		const now = Date.now();
		this.#storage.exec(
			`INSERT INTO secrets (name, iv, ciphertext, created_at, updated_at, source, proxy_only, agent_readable)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(name) DO UPDATE SET
			   iv = excluded.iv, ciphertext = excluded.ciphertext, updated_at = excluded.updated_at,
			   source = excluded.source, proxy_only = excluded.proxy_only, agent_readable = excluded.agent_readable`,
			name,
			iv,
			ciphertext,
			now,
			now,
			options.source ?? "api",
			options.proxyOnly ? 1 : 0,
			options.agentReadable === false ? 0 : 1,
		);
	}

	delete(name: string): boolean {
		return this.#storage.exec("DELETE FROM secrets WHERE name = ? RETURNING name", name).toArray().length > 0;
	}

	/** Metadata only, plus `decryptable`: false for a row that no longer decrypts under the current key - never fatal. */
	async list(): Promise<(SecretMeta & { name: string; decryptable: boolean })[]> {
		const rows = this.#storage.exec("SELECT * FROM secrets ORDER BY name").toArray() as Row[];
		const key = await this.#key();
		return Promise.all(
			rows.map(async (row) => ({
				name: row.name,
				...rowToMeta(row),
				decryptable: (await decrypt(key, row.name, row.iv, row.ciphertext)) !== undefined,
			})),
		);
	}

	/**
	 * Every value that still decrypts, for the output redaction registry. Best effort: with nothing stored, or a missing or
	 * malformed key (so nothing could have been stored or decrypted), it is empty and the problem is logged once.
	 */
	async values(): Promise<string[]> {
		const rows = this.#storage.exec("SELECT * FROM secrets").toArray() as Row[];
		if (rows.length === 0) return [];
		let key: CryptoKey;
		try {
			key = await this.#key();
		} catch (error) {
			if (!this.#warned) console.error("secrets cannot be loaded for masking, the encryption key is unusable", error);
			this.#warned = true;
			return [];
		}
		const values = await Promise.all(rows.map((row) => decrypt(key, row.name, row.iv, row.ciphertext)));
		return values.filter((v): v is string => v !== undefined);
	}

	#row(name: string): Row | undefined {
		return (this.#storage.exec("SELECT * FROM secrets WHERE name = ?", name).toArray() as Row[])[0];
	}
}

function rowToMeta(row: Row): SecretMeta {
	return {
		createdAt: new Date(row.created_at).toISOString(),
		updatedAt: new Date(row.updated_at).toISOString(),
		source: row.source,
		proxyOnly: Boolean(row.proxy_only),
		agentReadable: Boolean(row.agent_readable),
	};
}
