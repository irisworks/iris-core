import { formatEventMessage, type IrisEvent } from "@irisworks/iris-runtime/event-format";
import { Cron } from "croner";

/** The one thing the table needs from storage: a Durable Object's `sql.exec`, or a test double. */
export interface SqlLike {
	exec(query: string, ...bindings: unknown[]): { toArray(): any[] };
}

export interface ScheduleRow {
	id: string;
	channel_id: string;
	type: "immediate" | "one-shot" | "periodic";
	text: string;
	at: string | null; // ISO 8601 with offset (one-shot)
	schedule: string | null; // cron (periodic)
	timezone: string | null; // IANA (periodic)
	next_run_at: number; // ms since the epoch
	last_run_at: number | null;
	created_at: number;
	attempts: number; // failed deliveries of the current run
	retry_at: number | null; // when to try again after a failure
}

// A strict ISO 8601 time with an offset: Date.parse alone also accepts strings such as "Mar 7 2026 12:00 GMT+0100".
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i;

const MAX_TEXT_CHARS = 4000;
/** A conversation can hold this many events: a runaway agent should not fill the table. */
const MAX_PER_CHANNEL = 100;
/** A failed delivery is tried again after 30 s, 60 s, 2 min... up to an hour, and dropped after this many tries. */
const MAX_ATTEMPTS = 8;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 3_600_000;

const eventOf = (row: ScheduleRow): IrisEvent =>
	row.type === "immediate"
		? { type: "immediate", channelId: row.channel_id, text: row.text }
		: row.type === "one-shot"
			? { type: "one-shot", channelId: row.channel_id, text: row.text, at: row.at! }
			: { type: "periodic", channelId: row.channel_id, text: row.text, schedule: row.schedule!, timezone: row.timezone! };

/**
 * Reminders and recurring events in core's three types (`immediate`, `one-shot`, `periodic`), in one table.
 * It holds the rows and decides what is due; the Durable Object owns the alarm and the delivery.
 */
export class Schedules {
	constructor(private readonly sql: SqlLike) {
		sql.exec(
			`CREATE TABLE IF NOT EXISTS schedules (
				id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL,
				at TEXT, schedule TEXT, timezone TEXT,
				next_run_at INTEGER NOT NULL, last_run_at INTEGER, created_at INTEGER NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER
			)`,
		);
		sql.exec("CREATE INDEX IF NOT EXISTS schedules_next ON schedules (next_run_at)");
		sql.exec("CREATE INDEX IF NOT EXISTS schedules_channel ON schedules (channel_id)");
	}

	/**
	 * Adds an event, or says what is wrong with it. `minIntervalMs` refuses a repeating event that fires more
	 * often than that (the agent's tool sets it, so a confused agent cannot message itself every minute).
	 */
	create(event: IrisEvent, now = Date.now(), minIntervalMs = 0): { id: string } | { error: string } {
		// The fields come from JSON a caller sent, so check their types before using them.
		for (const key of ["channelId", "text", "at", "schedule", "timezone"] as const) {
			const value = (event as unknown as Record<string, unknown>)[key];
			if (value !== undefined && typeof value !== "string") return { error: `${key} must be a string` };
		}
		if (!event.channelId?.trim()) return { error: "channelId is required" };
		if (!event.text?.trim()) return { error: "text is required" };
		if (event.text.length > MAX_TEXT_CHARS) return { error: `text is over ${MAX_TEXT_CHARS} characters` };
		if (this.list(event.channelId).length >= MAX_PER_CHANNEL) return { error: `a conversation can hold at most ${MAX_PER_CHANNEL} scheduled events` };
		const next = this.#firstRun(event, now);
		if (typeof next === "object") return next;
		if (event.type === "periodic" && minIntervalMs > 0) {
			const second = nextTick(event.schedule, event.timezone, next);
			if (second !== undefined && second - next < minIntervalMs) return { error: `a repeating event can fire at most once every ${minIntervalMs / 60_000} minutes` };
		}
		const id = `schedule-${now}-${crypto.randomUUID().slice(0, 8)}`;
		const at = event.type === "one-shot" ? event.at : null;
		const [schedule, timezone] = event.type === "periodic" ? [event.schedule, event.timezone] : [null, null];
		this.sql.exec(
			"INSERT INTO schedules (id, channel_id, type, text, at, schedule, timezone, next_run_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			id, event.channelId, event.type, event.text, at, schedule, timezone, next, now,
		);
		return { id };
	}

	#firstRun(event: IrisEvent, now: number): number | { error: string } {
		if (event.type === "immediate") return now;
		if (event.type === "one-shot") {
			const time = Date.parse(event.at);
			if (!ISO_WITH_OFFSET.test(event.at ?? "") || !Number.isFinite(time)) return { error: "at must be an ISO 8601 time with an offset, such as 2026-07-20T17:00:00+05:30" };
			return time;
		}
		if (event.type === "periodic") {
			if (!event.schedule || !event.timezone) return { error: "periodic events need schedule (cron) and timezone (IANA)" };
			return nextTick(event.schedule, event.timezone, now) ?? { error: `invalid cron or timezone, or it never fires: ${event.schedule} ${event.timezone}` };
		}
		return { error: `unknown event type '${(event as { type: string }).type}'` };
	}

	list(channelId?: string): ScheduleRow[] {
		return channelId === undefined
			? this.sql.exec("SELECT * FROM schedules ORDER BY next_run_at").toArray()
			: this.sql.exec("SELECT * FROM schedules WHERE channel_id = ? ORDER BY next_run_at", channelId).toArray();
	}

	/** Cancels one event. With `channelId`, only if it belongs to that conversation. */
	cancel(id: string, channelId?: string): boolean {
		const where = channelId === undefined ? ["id = ?", [id]] : ["id = ? AND channel_id = ?", [id, channelId]];
		const found = this.sql.exec(`SELECT 1 FROM schedules WHERE ${where[0]}`, ...(where[1] as string[])).toArray().length > 0;
		if (found) this.sql.exec(`DELETE FROM schedules WHERE ${where[0]}`, ...(where[1] as string[]));
		return found;
	}

	/** For deleting a conversation: its events must not revive it later. Returns how many were removed. */
	cancelChannel(channelId: string): number {
		const count = this.sql.exec("SELECT COUNT(*) AS n FROM schedules WHERE channel_id = ?", channelId).toArray()[0].n as number;
		this.sql.exec("DELETE FROM schedules WHERE channel_id = ?", channelId);
		return count;
	}

	/** When the single alarm should go off: the earliest due time, if there is any event. */
	nextAlarm(): number | undefined {
		return this.sql.exec("SELECT MIN(COALESCE(retry_at, next_run_at)) AS t FROM schedules").toArray()[0].t ?? undefined;
	}

	/**
	 * Delivers every event that is due, all at once so one slow conversation holds up no other. `operationId`
	 * is `<event id>:<the time it was due>`, the same on every retry, so the conversation drops a duplicate.
	 * A one-shot or immediate event is removed once delivered; a periodic one moves to its next FUTURE tick,
	 * so a missed run fires once, not once per missed tick. A failed delivery is tried again later with a
	 * growing delay, and the event is dropped after MAX_ATTEMPTS (a periodic one skips to its next tick).
	 */
	async fireDue(now: number, deliver: (channelId: string, text: string, operationId: string) => Promise<void>): Promise<void> {
		const due: ScheduleRow[] = this.sql.exec("SELECT * FROM schedules WHERE COALESCE(retry_at, next_run_at) <= ? ORDER BY next_run_at", now).toArray();
		const results = await Promise.allSettled(
			due.map((row) => deliver(row.channel_id, formatEventMessage(row.id, eventOf(row)), `${row.id}:${row.next_run_at}`)),
		);
		due.forEach((row, i) => {
			const result = results[i];
			const failed = result.status === "rejected";
			if (failed) console.error(`could not deliver ${row.id} to ${row.channel_id} (try ${row.attempts + 1})`, result.reason);
			if (failed && row.attempts + 1 < MAX_ATTEMPTS) {
				const wait = Math.min(RETRY_BASE_MS * 2 ** row.attempts, RETRY_MAX_MS);
				this.sql.exec("UPDATE schedules SET attempts = attempts + 1, retry_at = ? WHERE id = ?", now + wait, row.id);
				return;
			}
			if (failed) console.error(`dropping ${row.id}: it could not be delivered after ${MAX_ATTEMPTS} tries`);
			const next = row.type === "periodic" ? nextTick(row.schedule!, row.timezone!, now) : undefined;
			if (next === undefined) this.sql.exec("DELETE FROM schedules WHERE id = ?", row.id);
			else this.sql.exec("UPDATE schedules SET next_run_at = ?, last_run_at = ?, attempts = 0, retry_at = NULL WHERE id = ?", next, failed ? row.last_run_at : now, row.id);
		});
	}
}

/** The first run of a cron after `after` (ms), or undefined when the cron or timezone is invalid or it never fires. */
function nextTick(schedule: string, timezone: string, after: number): number | undefined {
	try {
		return new Cron(schedule, { timezone }).nextRun(new Date(after))?.getTime();
	} catch {
		return undefined;
	}
}
