import { describe, expect, it } from "vitest";
import { SessionRegistry } from "../../src/sessions/session-registry";
import { nodeSql } from "../node-sql";

function registry(): SessionRegistry {
	return new SessionRegistry(nodeSql());
}

describe("SessionRegistry.upsert", () => {
	it("creates a row with the given fields", () => {
		const r = registry();
		const row = r.upsert({ id: "s1", transport: "api", title: "hi", userId: "u1", metadata: { a: 1 } });
		expect(row).toMatchObject({ id: "s1", transport: "api", title: "hi", userId: "u1", status: "active", metadata: { a: 1 } });
		expect(row.createdAt).toBe(row.lastActiveAt);
	});

	it("on a repeat call, only touches last_active_at - never clobbers title/userId/metadata set since", () => {
		const r = registry();
		r.upsert({ id: "s1", transport: "api", title: "first", metadata: { a: 1 } });
		r.patch("s1", { title: "patched" });
		const before = r.get("s1")!;
		const after = r.upsert({ id: "s1", transport: "api", title: "ignored", metadata: { b: 2 } });
		expect(after.title).toBe("patched");
		expect(after.metadata).toEqual({ a: 1 });
		expect(after.lastActiveAt).toBeGreaterThanOrEqual(before.lastActiveAt);
	});

	it("allows two sessions with no external_key (NULLs are distinct in SQLite's UNIQUE)", () => {
		const r = registry();
		expect(() => {
			r.upsert({ id: "s1", transport: "api" });
			r.upsert({ id: "s2", transport: "api" });
		}).not.toThrow();
	});

	it("refuses the same (transport, external_key) pair twice", () => {
		const r = registry();
		r.upsert({ id: "s1", transport: "telegram", externalKey: "tg-1" });
		expect(() => r.upsert({ id: "s2", transport: "telegram", externalKey: "tg-1" })).toThrow();
	});

	it("rejects an invalid id or userId", () => {
		const r = registry();
		expect(() => r.upsert({ id: "bad id!", transport: "api" })).toThrow();
		expect(() => r.upsert({ id: "s1", transport: "api", userId: "bad id!" })).toThrow();
	});
});

describe("SessionRegistry.touch", () => {
	it("freshens last_active_at on an active row, and does nothing on a missing one", () => {
		const r = registry();
		const created = r.upsert({ id: "s1", transport: "api" });
		r.touch("s1");
		expect(r.get("s1")!.lastActiveAt).toBeGreaterThanOrEqual(created.lastActiveAt);
		expect(() => r.touch("nope")).not.toThrow();
	});

	it("does nothing on a deleting row", () => {
		const r = registry();
		r.upsert({ id: "s1", transport: "api" });
		r.markDeleting("s1");
		const before = r.get("s1")!.lastActiveAt;
		r.touch("s1");
		expect(r.get("s1")!.lastActiveAt).toBe(before);
	});
});

describe("SessionRegistry.get", () => {
	it("returns undefined for a session that does not exist", () => {
		expect(registry().get("nope")).toBeUndefined();
	});
});

describe("SessionRegistry.list", () => {
	it("pages by last_active_at, newest first, with a stable order within the same millisecond", () => {
		const r = registry();
		for (const id of ["a", "b", "c", "d", "e"]) r.upsert({ id, transport: "api" });
		const page1 = r.list({ limit: 2 });
		expect(page1.sessions).toHaveLength(2);
		expect(page1.sessions.map((s) => s.id)).toEqual(["e", "d"]);
		expect(page1.nextCursor).toBeDefined();

		const page2 = r.list({ limit: 2, cursor: page1.nextCursor });
		expect(page2.sessions.map((s) => s.id)).toEqual(["c", "b"]);
		expect(page2.nextCursor).toBeDefined();

		const page3 = r.list({ limit: 2, cursor: page2.nextCursor });
		expect(page3.sessions.map((s) => s.id)).toEqual(["a"]);
		expect(page3.nextCursor).toBeUndefined();
	});

	it("returns an empty page with no cursor when there are no sessions", () => {
		expect(registry().list()).toEqual({ sessions: [], nextCursor: undefined });
	});

	it("leaves out a deleting row", () => {
		const r = registry();
		r.upsert({ id: "s1", transport: "api" });
		r.markDeleting("s1");
		expect(r.list().sessions).toEqual([]);
	});
});

describe("SessionRegistry.patch", () => {
	it("only touches a field the patch actually includes - an omitted key leaves it untouched", () => {
		const r = registry();
		r.upsert({ id: "s1", transport: "api", title: "first", metadata: { a: 1 } });
		const titleOnly = r.patch("s1", { title: "second" })!;
		expect(titleOnly).toMatchObject({ title: "second", metadata: { a: 1 } });

		const metadataOnly = r.patch("s1", { metadata: { b: 2 } })!;
		expect(metadataOnly).toMatchObject({ title: "second", metadata: { a: 1, b: 2 } });
	});

	it("returns undefined for a session that does not exist", () => {
		expect(registry().patch("nope", { title: "x" })).toBeUndefined();
	});
});

describe("SessionRegistry delete bookkeeping", () => {
	it("markDeleting flips the status and is idempotent; remove drops the row entirely", () => {
		const r = registry();
		r.upsert({ id: "s1", transport: "api" });
		expect(r.markDeleting("s1")).toBe(true);
		expect(r.get("s1")!.status).toBe("deleting");
		expect(r.markDeleting("s1")).toBe(true); // retrying a delete is safe
		expect(r.markDeleting("nope")).toBe(false);

		r.remove("s1");
		expect(r.get("s1")).toBeUndefined();
	});
});
