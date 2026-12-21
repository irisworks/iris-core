import { describe, expect, it } from "vitest";
import { stripModelArtifacts } from "../../src/agent/model-artifacts";

describe("stripModelArtifacts", () => {
	it("removes Harmony-format special tokens, leaving surrounding text", () => {
		expect(stripModelArtifacts("<|start|>assistant<|channel|>final<|message|>Hi there")).toBe("assistantfinalHi there");
	});

	it("leaves ordinary text untouched", () => {
		expect(stripModelArtifacts("Hi there, nothing odd here.")).toBe("Hi there, nothing odd here.");
	});

	it("leaves a literal pipe or angle bracket that isn't a token delimiter untouched", () => {
		expect(stripModelArtifacts("a < b | c > d")).toBe("a < b | c > d");
	});
});
