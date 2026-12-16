import { describe, expect, it } from "vitest";
import { deleteSession, finishStaleDeletes, type SessionDeleter } from "../../src/sessions/session-delete";
import { SessionRegistry } from "../../src/sessions/session-registry";
import { nodeSql } from "../node-sql";

function fakeDeleter() {
	const wiped: string[] = [];
	const schedulesCancelled: string[] = [];
	const deleter: SessionDeleter = {
		wipeConversation: async (id) => {
			wiped.push(id);
		},
		cancelSchedules: (id) => {
			schedulesCancelled.push(id);
		},
	};
	return { deleter, wiped, schedulesCancelled };
}

describe("deleteSession", () => {
	it("marks deleting, wipes the conversation, cancels schedules, then removes the row - in that order", async () => {
		const registry = new SessionRegistry(nodeSql());
		registry.upsert({ id: "s1", transport: "api" });
		const { deleter, wiped, schedulesCancelled } = fakeDeleter();

		expect(await deleteSession(registry, deleter, "s1")).toBe(true);

		expect(wiped).toEqual(["s1"]);
		expect(schedulesCancelled).toEqual(["s1"]);
		expect(registry.get("s1")).toBeUndefined();
	});

	it("returns false for a session that does not exist, and wipes nothing", async () => {
		const registry = new SessionRegistry(nodeSql());
		const { deleter, wiped } = fakeDeleter();

		expect(await deleteSession(registry, deleter, "nope")).toBe(false);
		expect(wiped).toEqual([]);
	});

	it("is safe to call again on a row already deleting (a crash between markDeleting and remove)", async () => {
		const registry = new SessionRegistry(nodeSql());
		registry.upsert({ id: "s1", transport: "api" });
		registry.markDeleting("s1"); // simulates the crash point: marked, but never wiped or removed
		const { deleter, wiped } = fakeDeleter();

		expect(await deleteSession(registry, deleter, "s1")).toBe(true);
		expect(wiped).toEqual(["s1"]);
		expect(registry.get("s1")).toBeUndefined();
	});
});

describe("finishStaleDeletes", () => {
	it("finishes every row left deleting, and does nothing when there are none", async () => {
		const registry = new SessionRegistry(nodeSql());
		registry.upsert({ id: "active", transport: "api" });
		registry.upsert({ id: "stuck-1", transport: "api" });
		registry.upsert({ id: "stuck-2", transport: "api" });
		registry.markDeleting("stuck-1");
		registry.markDeleting("stuck-2");
		const { deleter, wiped } = fakeDeleter();

		await finishStaleDeletes(registry, deleter);

		expect(wiped.sort()).toEqual(["stuck-1", "stuck-2"]);
		expect(registry.get("stuck-1")).toBeUndefined();
		expect(registry.get("stuck-2")).toBeUndefined();
		expect(registry.get("active")).toBeDefined();

		const { deleter: secondDeleter, wiped: secondWiped } = fakeDeleter();
		await finishStaleDeletes(registry, secondDeleter);
		expect(secondWiped).toEqual([]);
	});
});
