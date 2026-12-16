import { describe, expect, it, vi } from "vitest";
import { RUN_CODE_DEFAULT_TIMEOUT_MS, RUN_CODE_MAX_OUTPUT_CHARS, RUN_CODE_MAX_TIMEOUT_MS, runCode } from "../../src/tools/run-code";

/** A Workspace whose runtime answers every exec with `result`, recording what it was asked. */
function fakeWorkspace(result: Record<string, unknown>) {
	const exec = vi.fn(async () => ({ result: async () => ({ status: "completed", exitCode: 0, stdout: "", stderr: "", ...result }) }));
	return { exec, workspace: { runtime: { exec } } as never };
}

describe("runCode", () => {
	it("returns the script's value, then stdout and stderr", async () => {
		const { workspace } = fakeWorkspace({ value: { sum: 5 }, stdout: "hello\n", stderr: "warn\n" });
		const out = await runCode(workspace, { code: "export default () => 1", input: { a: 2 } });
		expect(out.isError).toBe(false);
		expect(out.text).toContain("Status: completed (exit code 0)");
		expect(out.text).toContain('"sum": 5');
		expect(out.text).toContain("stdout:\nhello");
		expect(out.text).toContain("stderr:\nwarn");
	});

	it("passes the code, the input and the codemode backend to the runtime", async () => {
		const { exec, workspace } = fakeWorkspace({});
		await runCode(workspace, { code: "export default () => 1", input: { a: 2 } });
		expect(exec).toHaveBeenCalledWith("export default () => 1", expect.objectContaining({ backend: "codemode", input: { a: 2 }, encoding: "utf8" }));
	});

	it("uses a 60 s default timeout and never more than 180 s", async () => {
		const { exec, workspace } = fakeWorkspace({});
		await runCode(workspace, { code: "x" });
		await runCode(workspace, { code: "x", timeoutSeconds: 10_000 });
		await runCode(workspace, { code: "x", timeoutSeconds: 0 });
		const timeouts = exec.mock.calls.map((call) => (call as unknown as [string, { timeoutMs: number }])[1].timeoutMs);
		expect(timeouts).toEqual([RUN_CODE_DEFAULT_TIMEOUT_MS, RUN_CODE_MAX_TIMEOUT_MS, 1000]);
		expect(RUN_CODE_DEFAULT_TIMEOUT_MS).toBe(60_000);
		expect(RUN_CODE_MAX_TIMEOUT_MS).toBe(180_000);
	});

	it("falls back to the default timeout for a value that is not a finite number", async () => {
		const { exec, workspace } = fakeWorkspace({});
		await runCode(workspace, { code: "x", timeoutSeconds: Number.NaN });
		expect((exec.mock.calls[0] as unknown as [string, { timeoutMs: number }])[1].timeoutMs).toBe(RUN_CODE_DEFAULT_TIMEOUT_MS);
	});

	it("returns the reason as an error when the run cannot start", async () => {
		const workspace = { runtime: { exec: vi.fn(async () => Promise.reject(new Error("worker loader unavailable"))) } } as never;
		const out = await runCode(workspace, { code: "x" });
		expect(out.isError).toBe(true);
		expect(out.text).toContain("could not be run: worker loader unavailable");
	});

	it("reports a run that did not complete as an error", async () => {
		const { workspace } = fakeWorkspace({ status: "failed", exitCode: 1, stderr: "Error: boom" });
		const out = await runCode(workspace, { code: "x" });
		expect(out.isError).toBe(true);
		expect(out.text).toContain("Status: failed");
		expect(out.text).toContain("Error: boom");
	});

	it("cuts each part at the output cap before it can enter the transcript", async () => {
		const { workspace } = fakeWorkspace({ stdout: "a".repeat(RUN_CODE_MAX_OUTPUT_CHARS * 3) });
		const out = await runCode(workspace, { code: "x" });
		expect(out.text.length).toBeLessThan(RUN_CODE_MAX_OUTPUT_CHARS + 200);
		expect(out.text).toContain("cut at");
	});
});
