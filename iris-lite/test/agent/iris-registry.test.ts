import type { ToolRegistration } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { irisRegistry } from "../../src/agent/iris-registry";
import { fakeMemory } from "../fake-memory";

const options = { transportId: () => "api", constitutionOverride: async () => undefined, memory: fakeMemory() };
const noCapabilities = {};
const withCode = { LOADER: {} as WorkerLoader };

async function callTool(registry: Awaited<ReturnType<typeof irisRegistry>>, name: string, args: object) {
	const tool = registry.snapshot().tools().find((entry) => entry.tool.name === name)?.tool;
	if (!tool) throw new Error(`tool ${name} not found`);
	return (tool as ToolRegistration).execute(args as never, { callId: "1" } as never, {} as never) as Promise<{
		output: { text?: string }[];
		isError?: boolean;
	}>;
}

describe("irisRegistry", () => {
	it("returns a fresh registry each call, not a shared one", async () => {
		expect(await irisRegistry(options, noCapabilities)).not.toBe(await irisRegistry(options, noCapabilities));
	});

	it("installs the iris extension and the agents.skills extension", async () => {
		const registry = await irisRegistry(options, noCapabilities);
		expect(registry.snapshot().extension("iris")).toBeDefined();
		expect(registry.snapshot().extension("agents.skills")).toBeDefined();
	});

	it("hides a skill that requires `code` without the LOADER binding, and activates it with the binding", async () => {
		const without = await irisRegistry(options, noCapabilities);
		const hiddenResult = await callTool(without, "activate_skill", { name: "example" });
		expect(hiddenResult.isError).toBe(true);

		const withLoader = await irisRegistry(options, withCode);
		const activated = await callTool(withLoader, "activate_skill", { name: "example" });
		expect(activated.isError).toBeFalsy();
	});

	it("reads a bundled skill's resource file once activated", async () => {
		const registry = await irisRegistry(options, withCode);
		const result = await callTool(registry, "read_skill_resource", { name: "example", path: "notes.md" });
		expect(result.isError).toBeFalsy();
		expect(result.output[0]?.text).toContain("ships inside");
	});
});
