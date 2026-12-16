import { describe, expect, it } from "vitest";
import { applyWrite, fitToCap, MEMORY_CAP_BYTES, memoryUserId } from "../../src/agent/memory";

describe("applyWrite", () => {
	it("appends on a new line, and starts the layer when it is empty", () => {
		expect(applyWrite("", "append", "a")).toEqual({ content: "a" });
		expect(applyWrite("a\n", "append", "b")).toEqual({ content: "a\nb" });
	});

	it("replaces the whole layer", () => {
		expect(applyWrite("old", "replace", "new")).toEqual({ content: "new" });
	});

	it("refuses to go over the cap, counting bytes not characters", () => {
		expect(applyWrite("", "replace", "x".repeat(MEMORY_CAP_BYTES))).toEqual({ content: "x".repeat(MEMORY_CAP_BYTES) });
		expect(applyWrite("x".repeat(MEMORY_CAP_BYTES), "append", "y")).toHaveProperty("error");
		expect(applyWrite("", "replace", "é".repeat(MEMORY_CAP_BYTES / 2 + 1))).toHaveProperty("error"); // 2 bytes each
	});
});

describe("fitToCap", () => {
	it("leaves a layer within the cap alone and marks a cut one", () => {
		expect(fitToCap("short")).toBe("short");
		const cut = fitToCap("x".repeat(MEMORY_CAP_BYTES + 10));
		expect(cut).toContain("[truncated");
		expect(cut.startsWith("x".repeat(MEMORY_CAP_BYTES))).toBe(true);
	});
});

describe("fitToCap on multi-byte text", () => {
	it("does not leave a broken character at the cut", () => {
		expect(fitToCap("é".repeat(10), 5)).toMatch(/^éé\n\[truncated/); // 5 bytes cut the third é in half
	});
});

describe("memoryUserId", () => {
	it("uses the stored id, else owner for Telegram, else none", () => {
		expect(memoryUserId("api", "u1")).toBe("u1");
		expect(memoryUserId("telegram", undefined)).toBe("owner");
		expect(memoryUserId("api", undefined)).toBeUndefined();
	});

	it("treats an invalid id as no user, not an error", () => {
		expect(memoryUserId("api", "a b")).toBeUndefined();
		expect(memoryUserId("telegram", "../x")).toBeUndefined();
	});
});
