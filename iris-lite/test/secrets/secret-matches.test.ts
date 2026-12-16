import { describe, expect, it } from "vitest";
import { secretMatches } from "../../src/secrets/secret-matches";

describe("secretMatches", () => {
	it("matches identical secrets", () => {
		expect(secretMatches("abc", "abc")).toBe(true);
	});

	it("rejects a different secret of the same length", () => {
		expect(secretMatches("abd", "abc")).toBe(false);
	});

	it("rejects a different secret of a different length", () => {
		expect(secretMatches("a", "abc")).toBe(false);
	});

	it("rejects an empty presented value against a real secret", () => {
		expect(secretMatches("", "abc")).toBe(false);
	});
});
