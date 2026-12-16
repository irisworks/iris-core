import { describe, expect, it } from "vitest";
import { generateApiToken, generateEncryptionKey } from "../../scripts/install/keys.mjs";

describe("generateApiToken", () => {
	it("returns a long random hex string, different each call", () => {
		const a = generateApiToken();
		const b = generateApiToken();
		expect(a).toMatch(/^[0-9a-f]{64}$/);
		expect(a).not.toBe(b);
	});
});

describe("generateEncryptionKey", () => {
	it("returns base64 of exactly 32 random bytes, as SecretStore requires", () => {
		const key = generateEncryptionKey();
		expect(Buffer.from(key, "base64")).toHaveLength(32);
		expect(generateEncryptionKey()).not.toBe(key);
	});
});
