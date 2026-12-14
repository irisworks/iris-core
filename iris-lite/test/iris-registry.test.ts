import { describe, expect, it } from "vitest";
import { irisRegistry } from "../src/iris-registry";
import { fakeMemory } from "./fake-memory";

const options = { transportId: () => "api", constitutionOverride: async () => undefined, memory: fakeMemory() };

describe("irisRegistry", () => {
	it("returns a fresh registry each call, not a shared one", () => {
		expect(irisRegistry(options)).not.toBe(irisRegistry(options));
	});

	it("installs the iris extension", () => {
		expect(irisRegistry(options).snapshot().extension("iris")).toBeDefined();
	});
});
