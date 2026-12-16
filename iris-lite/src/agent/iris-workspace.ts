import { DurableObject } from "cloudflare:workers";
import { SESSION_USER_ID_RE } from "@irisworks/iris-runtime/transport-types";
import type { Env } from "../env";
import { applyWrite, GLOBAL_MEMORY_SEED, type MemoryWriteMode } from "./memory";
import { deleteSession as runDeleteSession, finishStaleDeletes, type SessionDeleter } from "../sessions/session-delete";
import { SessionRegistry, type SessionRow, type SessionStatus, type SessionTransport } from "../sessions/session-registry";
import { McpServerStore, type McpServerRow } from "../mcp/mcp-store";
import { SecretStore, type SetSecretOptions } from "../secrets/secret-store";
import { TelegramClaim, type TelegramOwner } from "../transports/telegram/telegram-claim";
import { Schedules, type ScheduleRow } from "../tools/schedules";
import type { IrisEvent } from "@irisworks/iris-runtime/event-format";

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
 * session registry, secrets, and schedules (with the one alarm).
 */
export class IrisWorkspace extends DurableObject<Env> {
	readonly #sessions: SessionRegistry;
	readonly #schedules: Schedules;
	readonly #activityStreams = new Set<ReadableStreamDefaultController<Uint8Array>>();
	readonly #deleter: SessionDeleter = {
		wipeConversation: (id) => this.env.IRIS_CHANNEL.getByName(id).deleteConversation(),
		// A deleted conversation's events must not revive it. The alarm may now be stale; it fires, finds nothing due and re-arms.
		cancelSchedules: (id) => {
			this.#schedules.cancelChannel(id);
			void this.#arm();
		},
	};
	readonly #secrets: SecretStore;
	readonly #mcpServers: McpServerStore;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.#schedules = new Schedules(ctx.storage.sql);
		// After a restart the alarm may be gone or stale (a failed delivery left an event due): set it again.
		ctx.blockConcurrencyWhile(() => this.#arm());
		ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		ctx.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS memory (scope TEXT NOT NULL, owner TEXT NOT NULL, content TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (scope, owner))",
		);
		// Seeds once: after this the row exists, even if the agent later empties it.
		ctx.storage.sql.exec("INSERT OR IGNORE INTO memory VALUES ('global', '', ?, ?)", GLOBAL_MEMORY_SEED, Date.now());
		this.#sessions = new SessionRegistry(ctx.storage.sql);
		this.#secrets = new SecretStore(ctx.storage.sql, env.IRIS_ENCRYPTION_KEY);
		this.#mcpServers = new McpServerStore(ctx.storage.sql);
	}

	fetch(request: Request): Response {
		if (request.method !== "GET" || new URL(request.url).pathname !== "/watch") return new Response("Not found", { status: 404 });

		let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
		let keepalive: ReturnType<typeof setInterval> | undefined;
		const stream = new ReadableStream<Uint8Array>({
			start: (streamController) => {
				controller = streamController;
				this.#activityStreams.add(streamController);
				streamController.enqueue(new TextEncoder().encode(": connected\n\n"));
				keepalive = setInterval(() => streamController.enqueue(new TextEncoder().encode(": keepalive\n\n")), 20_000);
			},
			cancel: () => {
				if (controller) this.#activityStreams.delete(controller);
				if (keepalive) clearInterval(keepalive);
			},
		});
		return new Response(stream, {
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
			},
		});
	}

	publishSessionActivity(sessionId: string): void {
		const frame = new TextEncoder().encode(`event: activity\ndata: ${JSON.stringify({ sessionId })}\n\n`);
		for (const controller of [...this.#activityStreams]) {
			try {
				controller.enqueue(frame);
			} catch {
				this.#activityStreams.delete(controller);
			}
		}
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

	/** Plaintext values, only for IrisChannel to register with the redaction backstop; never returned by a route. */
	secretValues(): Promise<string[]> {
		return this.#secrets.values();
	}

	listSecrets() {
		return this.#secrets.list();
	}

	getMcpServer(name: string): McpServerRow | undefined {
		return this.#mcpServers.get(name);
	}

	listMcpServers(): McpServerRow[] {
		return this.#mcpServers.list();
	}

	setMcpServer(name: string, url: string, headers: Record<string, string>): void {
		this.#mcpServers.set(name, url, headers);
	}

	/** Also removes its header secrets, so a deleted server leaves nothing orphaned in the secrets table. */
	deleteMcpServer(name: string): boolean {
		const row = this.#mcpServers.get(name);
		if (!row) return false;
		for (const secretName of Object.values(row.headers)) this.#secrets.delete(secretName);
		return this.#mcpServers.delete(name);
	}

	getSetting(key: string): unknown {
		const row = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key).toArray()[0];
		return row && JSON.parse(row.value);
	}

	setSetting(key: string, value: unknown): void {
		if (value === undefined) throw new Error(`setting "${key}" needs a value`);
		this.ctx.storage.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", key, JSON.stringify(value));
	}

	deleteSetting(key: string): void {
		this.ctx.storage.sql.exec("DELETE FROM settings WHERE key = ?", key);
	}

	// The claim methods are sync on purpose: a Durable Object runs one at a time, so two chats cannot both burn one token.
	#claim(): TelegramClaim {
		return new TelegramClaim({
			get: (key) => this.getSetting(key),
			set: (key, value) => this.setSetting(key, value),
			delete: (key) => this.deleteSetting(key),
		});
	}

	/** A new claim token, or `undefined` if the bot is already claimed. */
	beginTelegramClaim(): string | undefined {
		return this.#claim().begin();
	}

	/** `true` if the token was good and `owner` now owns the bot. */
	claimTelegram(token: string, owner: TelegramOwner): boolean {
		return this.#claim().claim(token, owner);
	}

	resetTelegramClaim(): void {
		this.#claim().reset();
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

	/** Adds an event (see `Schedules.create`) and points the alarm at the earliest one. */
	async createSchedule(event: IrisEvent, options: { minIntervalMs?: number } = {}): Promise<{ id: string } | { error: string }> {
		const result = this.#schedules.create(event, Date.now(), options.minIntervalMs);
		await this.#arm();
		return result;
	}

	listSchedules(channelId?: string): ScheduleRow[] {
		return this.#schedules.list(channelId);
	}

	async cancelSchedule(id: string, channelId?: string): Promise<boolean> {
		const found = this.#schedules.cancel(id, channelId);
		await this.#arm();
		return found;
	}

	/** Called when a conversation is deleted, so its events cannot revive it. */
	async cancelChannelSchedules(channelId: string): Promise<number> {
		const count = this.#schedules.cancelChannel(channelId);
		await this.#arm();
		return count;
	}

	/** The one alarm: fires every due event, then points itself at the next (a failed one waits out its retry delay). */
	async alarm(): Promise<void> {
		await this.#schedules.fireDue(Date.now(), (channelId, text, operationId) =>
			this.env.IRIS_CHANNEL.getByName(channelId).deliverEvent(text, operationId),
		);
		await this.#arm();
	}

	async #arm(): Promise<void> {
		const next = this.#schedules.nextAlarm();
		if (next === undefined) await this.ctx.storage.deleteAlarm();
		else await this.ctx.storage.setAlarm(next);
	}
}

function memoryOwner(scope: "global" | "user", owner: string): void {
	const valid = scope === "global" ? owner === "" : SESSION_USER_ID_RE.test(owner);
	if (!valid) throw new Error(`invalid memory owner for scope ${scope}`);
}
