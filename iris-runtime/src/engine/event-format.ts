/**
 * Event types, parsing and the `[EVENT:...]` message format, with no I/O: no
 * `fs`, `croner` or logger. Iris Lite uses it through
 * `@irisworks/iris-runtime/event-format`. The file watcher and timers stay in
 * events.ts, which re-exports these.
 */

// ============================================================================
// Event Types
// ============================================================================

export interface ImmediateEvent {
	type: "immediate";
	channelId: string;
	text: string;
}

export interface OneShotEvent {
	type: "one-shot";
	channelId: string;
	text: string;
	at: string; // ISO 8601 with timezone offset
	/** Fire through the `task` machinery instead of a full channel turn (issue
	 * #253) — gated on IRIS_TASKS_ENABLED at fire time, see execute() below. */
	runAsTask?: boolean;
}

export interface PeriodicEvent {
	type: "periodic";
	channelId: string;
	text: string;
	schedule: string; // cron syntax
	timezone: string; // IANA timezone
	/** Fire through the `task` machinery instead of a full channel turn (issue
	 * #253) — gated on IRIS_TASKS_ENABLED at fire time, see execute() below. */
	runAsTask?: boolean;
}

export type IrisEvent = ImmediateEvent | OneShotEvent | PeriodicEvent;

/** Parse and validate one event file. Throws a descriptive error on bad input. */
export function parseEvent(content: string, filename: string): IrisEvent | null {
	const data = JSON.parse(content);

	if (!data.type || !data.channelId || !data.text) {
		throw new Error(`Missing required fields (type, channelId, text) in ${filename}`);
	}

	switch (data.type) {
		case "immediate":
			return { type: "immediate", channelId: data.channelId, text: data.text };

		case "one-shot":
			if (!data.at) {
				throw new Error(`Missing 'at' field for one-shot event in ${filename}`);
			}
			return {
				type: "one-shot",
				channelId: data.channelId,
				text: data.text,
				at: data.at,
				runAsTask: data.runAsTask === true,
			};

		case "periodic":
			if (!data.schedule) {
				throw new Error(`Missing 'schedule' field for periodic event in ${filename}`);
			}
			if (!data.timezone) {
				throw new Error(`Missing 'timezone' field for periodic event in ${filename}`);
			}
			return {
				type: "periodic",
				channelId: data.channelId,
				text: data.text,
				schedule: data.schedule,
				timezone: data.timezone,
				runAsTask: data.runAsTask === true,
			};

		default:
			throw new Error(`Unknown event type '${data.type}' in ${filename}`);
	}
}

/** The text a fired event delivers to its channel: `[EVENT:<file>:<type>:<info>] <text>`. */
export function formatEventMessage(filename: string, event: IrisEvent): string {
	let scheduleInfo: string;
	switch (event.type) {
		case "immediate":
			scheduleInfo = "immediate";
			break;
		case "one-shot":
			scheduleInfo = event.at;
			break;
		case "periodic":
			scheduleInfo = event.schedule;
			break;
	}
	return `[EVENT:${filename}:${event.type}:${scheduleInfo}] ${event.text}`;
}
