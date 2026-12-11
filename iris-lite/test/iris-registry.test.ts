import { describe, expect, it } from "vitest";
import { irisRegistry } from "../src/iris-registry";

describe("irisRegistry", () => {
	it("returns a fresh registry each call, not a shared one", () => {
		const a = irisRegistry();
		const b = irisRegistry();
		expect(a).not.toBe(b);
	});
});
