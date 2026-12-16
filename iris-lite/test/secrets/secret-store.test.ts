import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { SecretStore } from "../../src/secrets/secret-store";
import { fakeSqlStorage } from "../fake-sql-storage";

const key32 = Buffer.alloc(32, 7).toString("base64");
const otherKey32 = Buffer.alloc(32, 9).toString("base64");

describe("SecretStore", () => {
	it("round-trips a value, with sensible defaults", async () => {
		const store = new SecretStore(fakeSqlStorage(), key32);
		await store.set("github-token", "ghp_abc123");
		await expect(store.get("github-token")).resolves.toBe("ghp_abc123");
		expect(store.meta("github-token")).toMatchObject({ source: "api", proxyOnly: false, agentReadable: true });
	});

	it("has() and delete()", async () => {
		const store = new SecretStore(fakeSqlStorage(), key32);
		expect(store.has("x")).toBe(false);
		await store.set("x", "v");
		expect(store.has("x")).toBe(true);
		expect(store.delete("x")).toBe(true);
		expect(store.has("x")).toBe(false);
		expect(store.delete("x")).toBe(false);
	});

	it("throws on an invalid name, before anything is written", async () => {
		const store = new SecretStore(fakeSqlStorage(), key32);
		await expect(store.set("has a space", "v")).rejects.toThrow(/invalid secret name/);
		expect(store.has("has a space")).toBe(false);
	});

	it("stores proxyOnly and agentReadable as given", async () => {
		const store = new SecretStore(fakeSqlStorage(), key32);
		await store.set("s", "v", { proxyOnly: true, agentReadable: false, source: "import" });
		expect(store.meta("s")).toMatchObject({ proxyOnly: true, agentReadable: false, source: "import" });
	});

	it("preserves createdAt on overwrite, bumps updatedAt", async () => {
		const store = new SecretStore(fakeSqlStorage(), key32);
		await store.set("s", "v1");
		const first = store.meta("s")!;
		await new Promise((r) => setTimeout(r, 2));
		await store.set("s", "v2");
		const second = store.meta("s")!;
		expect(second.createdAt).toBe(first.createdAt);
		expect(second.updatedAt).not.toBe(first.updatedAt);
		await expect(store.get("s")).resolves.toBe("v2");
	});

	it("fails closed (undefined, not a throw) under the wrong key", async () => {
		const storage = fakeSqlStorage();
		await new SecretStore(storage, key32).set("s", "v");
		await expect(new SecretStore(storage, otherKey32).get("s")).resolves.toBeUndefined();
	});

	it("fails closed when the key changes between writes (reopened under a new key)", async () => {
		const storage = fakeSqlStorage();
		await new SecretStore(storage, key32).set("s", "v");
		const reopened = new SecretStore(storage, otherKey32);
		await expect(reopened.get("s")).resolves.toBeUndefined();
	});

	it("fails closed on a tampered ciphertext", async () => {
		const storage = fakeSqlStorage();
		const store = new SecretStore(storage, key32);
		await store.set("s", "v");
		storage.exec("UPDATE secrets SET ciphertext = substr(ciphertext, 2) || 'A' WHERE name = ?", "s");
		await expect(store.get("s")).resolves.toBeUndefined();
	});

	it("returns undefined, not a throw, for a name that does not exist", async () => {
		const store = new SecretStore(fakeSqlStorage(), key32);
		await expect(store.get("nope")).resolves.toBeUndefined();
		expect(store.meta("nope")).toBeUndefined();
	});

	describe("list()", () => {
		it("never includes the value, the iv or the ciphertext", async () => {
			const store = new SecretStore(fakeSqlStorage(), key32);
			await store.set("s", "very-secret-value");
			const [row] = await store.list();
			const json = JSON.stringify(row);
			expect(json).not.toContain("very-secret-value");
			expect(row).not.toHaveProperty("iv");
			expect(row).not.toHaveProperty("ciphertext");
			expect(row).toMatchObject({ name: "s", source: "api", decryptable: true });
		});

		it("flags a row that no longer decrypts as decryptable: false, without failing the whole list", async () => {
			const storage = fakeSqlStorage();
			await new SecretStore(storage, key32).set("a", "v");
			await new SecretStore(storage, key32).set("b", "v");
			const reopened = new SecretStore(storage, otherKey32);
			const rows = await reopened.list();
			expect(rows).toHaveLength(2);
			expect(rows.every((r) => r.decryptable === false)).toBe(true);
		});

		it("is ordered by name and empty when there are no secrets", async () => {
			const store = new SecretStore(fakeSqlStorage(), key32);
			expect(await store.list()).toEqual([]);
			await store.set("zebra", "v");
			await store.set("apple", "v");
			const rows = await store.list();
			expect(rows.map((r) => r.name)).toEqual(["apple", "zebra"]);
		});
	});

	it("values() returns every decryptable value, and skips a row the key no longer opens", async () => {
		const sql = fakeSqlStorage();
		await new SecretStore(sql, key32).set("a", "value-one-111");
		await new SecretStore(sql, key32).set("b", "value-two-222");
		await expect(new SecretStore(sql, key32).values().then((v) => v.sort())).resolves.toEqual(["value-one-111", "value-two-222"]);
		await expect(new SecretStore(sql, otherKey32).values()).resolves.toEqual([]);
	});

	it("values() is empty, not an error, with no key or nothing stored", async () => {
		await expect(new SecretStore(fakeSqlStorage(), undefined as unknown as string).values()).resolves.toEqual([]);
		const sql = fakeSqlStorage();
		await new SecretStore(sql, key32).set("a", "value-one-111");
		await expect(new SecretStore(sql, undefined as unknown as string).values()).resolves.toEqual([]);
	});
});
