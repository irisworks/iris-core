import { describe, expect, it, vi } from "vitest";
import { bulkSecrets, deploy, listSecrets } from "../../scripts/install/wrangler.mjs";

function fakeRunner(responses: { code: number; stdout: string; stderr: string }[]) {
	const calls: { args: string[]; stdin?: string }[] = [];
	const runner = vi.fn((args: string[], options?: { stdin?: string }) => {
		calls.push({ args, stdin: options?.stdin });
		const response = responses.shift();
		if (!response) throw new Error(`fakeRunner: no response queued for ${JSON.stringify(args)}`);
		return Promise.resolve(response);
	});
	return { runner, calls };
}

describe("listSecrets", () => {
	it("parses wrangler's JSON output into a set of names", async () => {
		const { runner } = fakeRunner([{ code: 0, stdout: JSON.stringify([{ name: "A", type: "secret_text" }, { name: "B", type: "secret_text" }]), stderr: "" }]);
		await expect(listSecrets(runner)).resolves.toEqual(new Set(["A", "B"]));
	});

	it("throws with wrangler's own stderr on a non-zero exit", async () => {
		const { runner } = fakeRunner([{ code: 1, stdout: "", stderr: "not authenticated" }]);
		await expect(listSecrets(runner)).rejects.toThrow(/not authenticated/);
	});
});

describe("bulkSecrets", () => {
	it("pipes the secrets as JSON over stdin, never as a command-line argument", async () => {
		const { runner, calls } = fakeRunner([{ code: 0, stdout: "", stderr: "" }]);
		await bulkSecrets({ IRIS_API_TOKEN: "s3cret" }, runner);
		expect(calls).toEqual([{ args: ["secret", "bulk"], stdin: JSON.stringify({ IRIS_API_TOKEN: "s3cret" }) }]);
	});

	it("throws on a non-zero exit", async () => {
		const { runner } = fakeRunner([{ code: 1, stdout: "", stderr: "boom" }]);
		await expect(bulkSecrets({ A: "1" }, runner)).rejects.toThrow(/boom/);
	});
});

describe("deploy", () => {
	it("parses the deployed *.workers.dev URL out of wrangler's own output", async () => {
		const stdout = "Deployed iris-lite-dev triggers (1.2 sec)\n  https://iris-lite-dev.example.workers.dev\n";
		const { runner } = fakeRunner([{ code: 0, stdout, stderr: "" }]);
		await expect(deploy(runner)).resolves.toEqual({ stdout, url: "https://iris-lite-dev.example.workers.dev" });
	});

	it("throws if the URL cannot be found in the output", async () => {
		const { runner } = fakeRunner([{ code: 0, stdout: "Deployed, but no URL printed", stderr: "" }]);
		await expect(deploy(runner)).rejects.toThrow(/could not find the deployed Worker's URL/);
	});

	it("throws on a non-zero exit", async () => {
		const { runner } = fakeRunner([{ code: 1, stdout: "", stderr: "deploy failed" }]);
		await expect(deploy(runner)).rejects.toThrow(/deploy failed/);
	});
});
