import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { bulkSecrets, deploy, listSecrets, realRunner } from "../../scripts/install/wrangler.mjs";

function fakeRunner(responses: { code: number; stdout: string; stderr: string }[]) {
	const calls: { args: string[]; stdin?: string; env?: Record<string, string> }[] = [];
	const runner = vi.fn((args: string[], options?: { stdin?: string; env?: Record<string, string> }) => {
		calls.push({ args, stdin: options?.stdin, env: options?.env });
		const response = responses.shift();
		if (!response) throw new Error(`fakeRunner: no response queued for ${JSON.stringify(args)}`);
		return Promise.resolve(response);
	});
	return { runner, calls };
}

const ACCOUNT_ID = "acct-1";
const API_TOKEN = "tok-1";
const WORKER = "iris-lite-ann-test";
const CF_ENV = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID, CLOUDFLARE_API_TOKEN: API_TOKEN };

describe("listSecrets", () => {
	it("parses wrangler's JSON output into a set of names", async () => {
		const { runner } = fakeRunner([{ code: 0, stdout: JSON.stringify([{ name: "A", type: "secret_text" }, { name: "B", type: "secret_text" }]), stderr: "" }]);
		await expect(listSecrets(ACCOUNT_ID, API_TOKEN, WORKER, runner)).resolves.toEqual(new Set(["A", "B"]));
	});

	it("passes the account id and token through as the subprocess's own CLOUDFLARE_* env", async () => {
		const { runner, calls } = fakeRunner([{ code: 0, stdout: "[]", stderr: "" }]);
		await listSecrets(ACCOUNT_ID, API_TOKEN, WORKER, runner);
		expect(calls[0].env).toEqual(CF_ENV);
		expect(calls[0].args).toEqual(["secret", "list", "--name", WORKER]);
	});

	it("throws with wrangler's own stderr on a non-zero exit", async () => {
		const { runner } = fakeRunner([{ code: 1, stdout: "", stderr: "not authenticated" }]);
		await expect(listSecrets(ACCOUNT_ID, API_TOKEN, WORKER, runner)).rejects.toThrow(/not authenticated/);
	});

	/**
	 * The actual regression test: a real Cloudflare account run found that a true first-time
	 * install can never succeed, because `listSecrets` is called before the Worker's first
	 * `deploy()` ever runs, and `wrangler secret list` hard-fails (exit 1) against a Worker that
	 * doesn't exist yet - exactly the state of every first-time install. Stderr below is wrangler's
	 * own exact wording for this, captured from a real run against a real account and a never-
	 * deployed Worker name.
	 */
	it("treats a not-yet-deployed Worker as having no secrets, rather than throwing", async () => {
		const stderr = [
			'✘ [ERROR] Worker "iris-lite-m31test-spike" not found.',
			"",
			"  If this is a new Worker, run `wrangler deploy` first to create it.",
			"  Otherwise, check that the Worker name is correct and you're logged into the right account.",
			"",
		].join("\n");
		const { runner } = fakeRunner([{ code: 1, stdout: "", stderr }]);
		await expect(listSecrets(ACCOUNT_ID, API_TOKEN, WORKER, runner)).resolves.toEqual(new Set());
	});

	it("still throws on a non-zero exit that merely mentions 'not found' for an unrelated reason", async () => {
		const { runner } = fakeRunner([{ code: 1, stdout: "", stderr: "Error: config file not found at wrangler.jsonc" }]);
		await expect(listSecrets(ACCOUNT_ID, API_TOKEN, WORKER, runner)).rejects.toThrow(/config file not found/);
	});
});

describe("bulkSecrets", () => {
	it("pipes the secrets as JSON over stdin, never as a command-line argument, and passes the CLOUDFLARE_* env", async () => {
		const { runner, calls } = fakeRunner([{ code: 0, stdout: "", stderr: "" }]);
		await bulkSecrets({ IRIS_API_TOKEN: "s3cret" }, ACCOUNT_ID, API_TOKEN, WORKER, runner);
		expect(calls).toEqual([{ args: ["secret", "bulk", "--name", WORKER], stdin: JSON.stringify({ IRIS_API_TOKEN: "s3cret" }), env: CF_ENV }]);
	});

	it("throws on a non-zero exit", async () => {
		const { runner } = fakeRunner([{ code: 1, stdout: "", stderr: "boom" }]);
		await expect(bulkSecrets({ A: "1" }, ACCOUNT_ID, API_TOKEN, WORKER, runner)).rejects.toThrow(/boom/);
	});
});

describe("deploy", () => {
	it("parses the deployed *.workers.dev URL out of wrangler's own output, and passes the CLOUDFLARE_* env", async () => {
		const stdout = "Deployed iris-lite-dev triggers (1.2 sec)\n  https://iris-lite-dev.example.workers.dev\n";
		const { runner, calls } = fakeRunner([{ code: 0, stdout, stderr: "" }]);
		await expect(deploy(ACCOUNT_ID, API_TOKEN, WORKER, runner)).resolves.toEqual({ stdout, url: "https://iris-lite-dev.example.workers.dev" });
		expect(calls[0].env).toEqual(CF_ENV);
		expect(calls[0].args).toEqual(["deploy", "--name", WORKER]);
	});

	it("throws if the URL cannot be found in the output", async () => {
		const { runner } = fakeRunner([{ code: 0, stdout: "Deployed, but no URL printed", stderr: "" }]);
		await expect(deploy(ACCOUNT_ID, API_TOKEN, WORKER, runner)).rejects.toThrow(/could not find the deployed Worker's URL/);
	});

	it("throws on a non-zero exit", async () => {
		const { runner } = fakeRunner([{ code: 1, stdout: "", stderr: "deploy failed" }]);
		await expect(deploy(ACCOUNT_ID, API_TOKEN, WORKER, runner)).rejects.toThrow(/deploy failed/);
	});
});

/**
 * The actual regression test: a real Cloudflare account run found that `realRunner` spawned
 * `wrangler` with no `env` override at all, so the subprocess only ever inherited the parent
 * process's own environment - the account id/token the user just typed into a prompt never
 * reached it, so every wrangler-backed call was silently unauthenticated. `listSecrets`/
 * `bulkSecrets`/`deploy`'s own tests above only exercise the fake `runner` they're given, which
 * never touched real env passing at all - this test exercises `realRunner` itself, against a
 * fake `spawnImpl`, the only way to actually catch this.
 */
describe("realRunner", () => {
	function fakeChildProcess(stdout = "", stderr = "", code = 0) {
		const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; stdin: { end: ReturnType<typeof vi.fn> } };
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.stdin = { end: vi.fn() };
		queueMicrotask(() => {
			if (stdout) child.stdout.emit("data", stdout);
			if (stderr) child.stderr.emit("data", stderr);
			child.emit("close", code);
		});
		return child;
	}

	it("merges the given env over process.env, rather than replacing or dropping it", async () => {
		const spawnImpl = vi.fn().mockReturnValue(fakeChildProcess("[]"));
		await realRunner(["secret", "list"], { env: CF_ENV, spawnImpl });

		expect(spawnImpl).toHaveBeenCalledTimes(1);
		const [command, args, options] = spawnImpl.mock.calls[0];
		expect(command).toBe("npx");
		expect(args).toEqual(["wrangler", "secret", "list"]);
		expect(options.env).toMatchObject(CF_ENV);
		// process.env itself is still in there too - a parent env var (PATH, etc.) is not dropped.
		expect(options.env).toMatchObject({ PATH: process.env.PATH });
	});

	it("spawns with no env override at all when none is given (e.g. a command with nothing to authenticate)", async () => {
		const spawnImpl = vi.fn().mockReturnValue(fakeChildProcess("ok"));
		await realRunner(["--version"], { spawnImpl });
		expect(spawnImpl.mock.calls[0][2].env).toEqual(process.env);
	});
});
