import type { BrowserBinding } from "agents/browser";
import { describe, expect, it } from "vitest";
import { availableSkills, detectCapabilities } from "../../src/skills";

describe("detectCapabilities", () => {
	it("includes shell only when the container sandbox is enabled", () => {
		expect(detectCapabilities({})).not.toContain("shell");
		expect(detectCapabilities({ IRIS_SANDBOX_ENABLED: "true" })).toContain("shell");
		expect(detectCapabilities({ IRIS_SANDBOX_ENABLED: "false" })).not.toContain("shell");
	});

	it("includes browser only when both the BROWSER and LOADER bindings exist", () => {
		const browser = {} as BrowserBinding;
		expect(detectCapabilities({ BROWSER: browser })).not.toContain("browser");
		expect(detectCapabilities({ LOADER: {} as WorkerLoader })).not.toContain("browser");
		expect(detectCapabilities({ BROWSER: browser, LOADER: {} as WorkerLoader })).toContain("browser");
	});

	it("adds mcp:<server> only for servers that were actually ready this wake", () => {
		expect(detectCapabilities({})).not.toContain("mcp:demo");
		const capabilities = detectCapabilities({}, ["demo", "other"]);
		expect(capabilities).toContain("mcp:demo");
		expect(capabilities).toContain("mcp:other");
		expect(capabilities).not.toContain("mcp:configured-but-unreachable");
	});
});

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
