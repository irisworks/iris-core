import { describe, expect, it } from "vitest";
import { irisRegistry } from "../src/iris-registry";

const options = { transportId: () => "api", constitutionOverride: async () => undefined };

describe("irisRegistry", () => {
	it("returns a fresh registry each call, not a shared one", () => {
		expect(irisRegistry(options)).not.toBe(irisRegistry(options));
	});

	it("installs the iris extension", () => {
		expect(irisRegistry(options).snapshot().extension("iris")).toBeDefined();
	});
});
