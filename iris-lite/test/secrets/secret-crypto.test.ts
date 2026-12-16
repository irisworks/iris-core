import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { decrypt, encrypt, importKey, SECRET_NAME_RE } from "../../src/secrets/secret-crypto";

const key32 = Buffer.alloc(32, 7).toString("base64");
const otherKey32 = Buffer.alloc(32, 9).toString("base64");

describe("importKey", () => {
	it("imports a valid 32-byte base64 key", async () => {
		await expect(importKey(key32)).resolves.toBeDefined();
	});

	it("rejects a key of the wrong length with a clear error", async () => {
		await expect(importKey(Buffer.alloc(16).toString("base64"))).rejects.toThrow(/32 random bytes/);
		await expect(importKey("not base64 at all!!")).rejects.toThrow(/32 random bytes/);
	});
});

describe("encrypt/decrypt", () => {
	it("round-trips a value", async () => {
		const key = await importKey(key32);
		const { iv, ciphertext } = await encrypt(key, "github-token", "secret-value");
		await expect(decrypt(key, "github-token", iv, ciphertext)).resolves.toBe("secret-value");
	});

	it("uses a fresh iv each time, even for the same value", async () => {
		const key = await importKey(key32);
		const a = await encrypt(key, "n", "v");
		const b = await encrypt(key, "n", "v");
		expect(a.iv).not.toBe(b.iv);
	});

	it("fails closed (undefined, not a throw) under the wrong key", async () => {
		const key = await importKey(key32);
		const wrongKey = await importKey(otherKey32);
		const { iv, ciphertext } = await encrypt(key, "n", "v");
		await expect(decrypt(wrongKey, "n", iv, ciphertext)).resolves.toBeUndefined();
	});

	it("fails closed under a tampered ciphertext", async () => {
		const key = await importKey(key32);
		const { iv, ciphertext } = await encrypt(key, "n", "v");
		const bytes = Buffer.from(ciphertext, "base64");
		bytes[0] ^= 0xff;
		await expect(decrypt(key, "n", iv, bytes.toString("base64"))).resolves.toBeUndefined();
	});

	it("fails closed when the name (the AAD) does not match - a ciphertext cannot be moved to another name", async () => {
		const key = await importKey(key32);
		const { iv, ciphertext } = await encrypt(key, "github-token", "v");
		await expect(decrypt(key, "a-different-name", iv, ciphertext)).resolves.toBeUndefined();
	});
});

describe("SECRET_NAME_RE", () => {
	it("accepts letters, digits, underscore and hyphen up to 128 characters", () => {
		expect(SECRET_NAME_RE.test("github-token_1")).toBe(true);
		expect(SECRET_NAME_RE.test("a".repeat(128))).toBe(true);
	});

	it("rejects empty names, names over 128 characters, and other characters", () => {
		expect(SECRET_NAME_RE.test("")).toBe(false);
		expect(SECRET_NAME_RE.test("a".repeat(129))).toBe(false);
		expect(SECRET_NAME_RE.test("has a space")).toBe(false);
		expect(SECRET_NAME_RE.test("has.dot")).toBe(false);
	});
});
