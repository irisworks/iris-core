import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { Schedules } from "../../src/tools/schedules";
import { nodeSql } from "../node-workspace";

const T0 = Date.parse("2026-03-07T12:00:00Z");

function setup(db = new DatabaseSync(":memory:")) {
	const schedules = new Schedules(nodeSql(db).sql);
	const delivered: { channelId: string; text: string; operationId: string }[] = [];
	const deliver = async (channelId: string, text: string, operationId: string) => void delivered.push({ channelId, text, operationId });
	return { db, schedules, delivered, deliver };
}

describe("creating events", () => {
	it("adds the three event types and reports the earliest due time", () => {
		const { schedules } = setup();
		expect(schedules.nextAlarm()).toBeUndefined();
		schedules.create({ type: "periodic", channelId: "c1", text: "standup", schedule: "0 9 * * *", timezone: "UTC" }, T0);
		schedules.create({ type: "one-shot", channelId: "c1", text: "call", at: "2026-03-07T12:30:00+00:00" }, T0);
		expect(schedules.nextAlarm()).toBe(T0 + 30 * 60_000);
		schedules.create({ type: "immediate", channelId: "c2", text: "now" }, T0);
		expect(schedules.nextAlarm()).toBe(T0);
		expect(schedules.list("c1").map((r) => r.type)).toEqual(["one-shot", "periodic"]);
	});

	it("refuses bad input with a reason", () => {
		const { schedules } = setup();
		expect(schedules.create({ type: "immediate", channelId: "", text: "x" })).toHaveProperty("error");
		expect(schedules.create({ type: "immediate", channelId: "c", text: " " })).toHaveProperty("error");
		expect(schedules.create({ type: "one-shot", channelId: "c", text: "x", at: "2026-03-07T12:00:00" })).toMatchObject({ error: expect.stringContaining("offset") });
		expect(schedules.create({ type: "one-shot", channelId: "c", text: "x", at: "soon+01:00" })).toHaveProperty("error");
		expect(schedules.create({ type: "one-shot", channelId: "c", text: "x", at: "Mar 7 2026 12:00 GMT+0100" })).toHaveProperty("error"); // not ISO 8601
		expect(schedules.create({ type: "one-shot", channelId: "c", text: "x", at: "2026-03-07T12:00:00+0100" })).toHaveProperty("error"); // offset needs its colon
		expect(schedules.create({ type: "one-shot", channelId: "c", text: "x", at: "2026-03-07T17:30+05:30" })).toHaveProperty("id");
		expect(schedules.create({ type: "periodic", channelId: "c", text: "x", schedule: "not a cron", timezone: "UTC" })).toHaveProperty("error");
		expect(schedules.create({ type: "periodic", channelId: "c", text: "x", schedule: "0 9 * * *", timezone: "Not/AZone" })).toHaveProperty("error");
		expect(schedules.list()).toHaveLength(1); // only the valid one above
	});

	it("refuses fields of the wrong type instead of throwing", () => {
		const { schedules } = setup();
		const bad = (event: object) => schedules.create(event as never);
		expect(bad({ type: "immediate", channelId: 123, text: "x" })).toMatchObject({ error: "channelId must be a string" });
		expect(bad({ type: "immediate", channelId: "c", text: ["x"] })).toMatchObject({ error: "text must be a string" });
		expect(bad({ type: "one-shot", channelId: "c", text: "x", at: 5 })).toMatchObject({ error: "at must be a string" });
		expect(bad({ type: "periodic", channelId: "c", text: "x", schedule: { a: 1 }, timezone: "UTC" })).toMatchObject({ error: "schedule must be a string" });
		expect(schedules.list()).toEqual([]);
	});

	it("can refuse a repeating event that fires too often", () => {
		const { schedules } = setup();
		const every = (cron: string) => schedules.create({ type: "periodic", channelId: "c", text: "x", schedule: cron, timezone: "UTC" }, T0, 5 * 60_000);
		expect(every("* * * * *")).toMatchObject({ error: expect.stringContaining("every 5 minutes") });
		expect(every("*/2 * * * *")).toHaveProperty("error");
		expect(every("*/5 * * * *")).toHaveProperty("id");
		expect(every("0 9 * * *")).toHaveProperty("id");
		expect(schedules.create({ type: "periodic", channelId: "c", text: "x", schedule: "* * * * *", timezone: "UTC" }, T0)).toHaveProperty("id"); // no limit unless asked
	});

	it("limits the text and how many events one conversation can hold", () => {
		const { schedules } = setup();
		expect(schedules.create({ type: "immediate", channelId: "c", text: "x".repeat(4001) })).toMatchObject({ error: expect.stringContaining("4000") });
		for (let i = 0; i < 100; i++) schedules.create({ type: "immediate", channelId: "c", text: `n${i}` }, T0);
		expect(schedules.create({ type: "immediate", channelId: "c", text: "one too many" })).toMatchObject({ error: expect.stringContaining("at most 100") });
		expect(schedules.create({ type: "immediate", channelId: "other", text: "fine" })).toHaveProperty("id");
	});
});

describe("firing", () => {
	it("delivers a one-shot in core's [EVENT:...] format with a stable operation id, then removes it", async () => {
		const { schedules, delivered, deliver } = setup();
		const { id } = schedules.create({ type: "one-shot", channelId: "c1", text: "say hi", at: "2026-03-07T12:30:00Z" }, T0) as { id: string };
		await schedules.fireDue(T0 + 29 * 60_000, deliver);
		expect(delivered).toEqual([]);
		await schedules.fireDue(T0 + 30 * 60_000, deliver);
		expect(delivered).toEqual([{ channelId: "c1", text: `[EVENT:${id}:one-shot:2026-03-07T12:30:00Z] say hi`, operationId: `${id}:${T0 + 30 * 60_000}` }]);
		expect(schedules.list()).toEqual([]);
	});

	it("fires a missed one-shot late", async () => {
		const { schedules, delivered, deliver } = setup();
		schedules.create({ type: "one-shot", channelId: "c1", text: "late", at: "2026-03-07T12:30:00Z" }, T0);
		await schedules.fireDue(T0 + 5 * 3600_000, deliver);
		expect(delivered).toHaveLength(1);
	});

	it("fires a periodic event once per tick, and once, not once per missed tick, after a long downtime", async () => {
		const { schedules, delivered, deliver } = setup();
		const { id } = schedules.create({ type: "periodic", channelId: "c1", text: "hourly", schedule: "0 * * * *", timezone: "UTC" }, T0) as { id: string };
		expect(schedules.nextAlarm()).toBe(T0 + 3600_000);

		await schedules.fireDue(T0 + 3600_000, deliver); // on time
		expect(delivered).toHaveLength(1);
		expect(schedules.nextAlarm()).toBe(T0 + 2 * 3600_000);

		await schedules.fireDue(T0 + 10 * 3600_000 + 5 * 60_000, deliver); // 8 ticks missed, 10:05
		expect(delivered).toHaveLength(2);
		expect(delivered[1].operationId).toBe(`${id}:${T0 + 2 * 3600_000}`);
		expect(schedules.nextAlarm()).toBe(T0 + 11 * 3600_000); // the next FUTURE tick
		expect(schedules.list()[0].last_run_at).toBe(T0 + 10 * 3600_000 + 5 * 60_000);
	});

	it("follows the clock change: 09:00 in New York is 14:00Z before US daylight time and 13:00Z after", async () => {
		const { schedules } = setup();
		schedules.create({ type: "periodic", channelId: "c1", text: "morning", schedule: "0 9 * * *", timezone: "America/New_York" }, T0);
		expect(new Date(schedules.nextAlarm()!).toISOString()).toBe("2026-03-07T14:00:00.000Z");
		await schedules.fireDue(Date.parse("2026-03-07T14:00:00Z"), async () => {});
		expect(new Date(schedules.nextAlarm()!).toISOString()).toBe("2026-03-08T13:00:00.000Z");
	});

	it("delivers the others when one fails, and tries the failed one again later", async () => {
		const { schedules, delivered } = setup();
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		schedules.create({ type: "immediate", channelId: "broken", text: "a" }, T0);
		schedules.create({ type: "immediate", channelId: "fine", text: "b" }, T0 + 1);
		const flaky = async (channelId: string, text: string, operationId: string) => {
			if (channelId === "broken") throw new Error("object down");
			delivered.push({ channelId, text, operationId });
		};
		await schedules.fireDue(T0 + 10, flaky);
		expect(delivered.map((d) => d.channelId)).toEqual(["fine"]);
		expect(schedules.list().map((r) => r.channel_id)).toEqual(["broken"]);
		expect(schedules.nextAlarm()).toBe(T0 + 10 + 30_000); // not now: the alarm waits out the retry delay
		error.mockRestore();
	});

	it("waits longer after each failure, with the same operation id every time, and gives up after 8 tries", async () => {
		const { schedules } = setup();
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { id } = schedules.create({ type: "immediate", channelId: "c1", text: "once" }, T0) as { id: string };
		const seen: string[] = [];
		const fails = async (_c: string, _t: string, op: string) => { seen.push(op); throw new Error("down"); };
		let now = T0;
		const delays: number[] = [];
		for (let i = 0; i < 8; i++) {
			await schedules.fireDue(now, fails);
			const next = schedules.nextAlarm();
			if (next === undefined) break;
			delays.push(next - now);
			now = next;
		}
		expect(delays).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000]); // doubling
		expect(new Set(seen)).toEqual(new Set([`${id}:${T0}`])); // a retry is the same operation, so it is delivered once
		expect(seen).toHaveLength(8);
		expect(schedules.list()).toEqual([]); // dropped after the 8th try
		error.mockRestore();
	});

	it("moves a periodic event to its next tick when it cannot be delivered after 8 tries", async () => {
		const { schedules } = setup();
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		schedules.create({ type: "periodic", channelId: "c1", text: "hourly", schedule: "0 * * * *", timezone: "UTC" }, T0);
		let now = T0 + 3600_000;
		for (let i = 0; i < 8; i++) {
			await schedules.fireDue(now, async () => { throw new Error("down"); });
			now = schedules.nextAlarm()!;
		}
		expect(schedules.list()).toHaveLength(1); // still scheduled
		expect(schedules.list()[0].attempts).toBe(0);
		expect(schedules.nextAlarm()).toBeGreaterThan(T0 + 3600_000);
		error.mockRestore();
	});

	it("survives a restart: a new instance on the same database fires each event once", async () => {
		const first = setup();
		first.schedules.create({ type: "periodic", channelId: "c1", text: "tick", schedule: "*/10 * * * *", timezone: "UTC" }, T0);
		const restarted = setup(first.db); // the object was evicted and came back
		expect(restarted.schedules.nextAlarm()).toBe(T0 + 10 * 60_000);
		await restarted.schedules.fireDue(T0 + 10 * 60_000, restarted.deliver);
		await restarted.schedules.fireDue(T0 + 10 * 60_000, restarted.deliver); // the alarm ran twice
		expect(restarted.delivered).toHaveLength(1);
	});
});

describe("cancelling", () => {
	it("cancels by id, only inside the asking conversation when one is given", () => {
		const { schedules } = setup();
		const { id } = schedules.create({ type: "immediate", channelId: "c1", text: "x" }, T0) as { id: string };
		expect(schedules.cancel(id, "other")).toBe(false);
		expect(schedules.cancel(id, "c1")).toBe(true);
		expect(schedules.cancel(id)).toBe(false);
	});

	it("removes every event of a deleted conversation and leaves the rest", () => {
		const { schedules } = setup();
		schedules.create({ type: "immediate", channelId: "gone", text: "a" }, T0);
		schedules.create({ type: "periodic", channelId: "gone", text: "b", schedule: "0 9 * * *", timezone: "UTC" }, T0);
		schedules.create({ type: "immediate", channelId: "kept", text: "c" }, T0);
		expect(schedules.cancelChannel("gone")).toBe(2);
		expect(schedules.list().map((r) => r.channel_id)).toEqual(["kept"]);
	});
});
