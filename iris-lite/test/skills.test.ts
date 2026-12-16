import { describe, expect, it } from "vitest";
import { availableSkills } from "../src/skills";

describe("availableSkills", () => {
	it("always includes self-extend, which has no requirements", () => {
		expect(availableSkills({}).map((skill) => skill.name)).toContain("self-extend");
	});

	it("hides the example skill (requires: [code]) without a LOADER binding", () => {
		expect(availableSkills({}).map((skill) => skill.name)).not.toContain("example");
	});

	it("lists the example skill once a LOADER binding is present", () => {
		const names = availableSkills({ LOADER: {} as WorkerLoader }).map((skill) => skill.name);
		expect(names).toContain("example");
	});

	it("never changes order for the same capabilities (a deterministic index)", () => {
		const a = availableSkills({ LOADER: {} as WorkerLoader }).map((skill) => skill.name);
		const b = availableSkills({ LOADER: {} as WorkerLoader }).map((skill) => skill.name);
		expect(a).toEqual(b);
	});
});
