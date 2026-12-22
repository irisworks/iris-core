import { describe, expect, it, vi } from "vitest";
import { runInstall, workerNameFlag } from "../../scripts/install.mjs";

function fakePrompt(answers: string[]) {
	const asked: string[] = [];
	const prompt = vi.fn((question: string) => {
		asked.push(question);
		const next = answers.shift();
		if (next === undefined) throw new Error(`fakePrompt: no answer queued for "${question}"`);
		return Promise.resolve(next);
	});
	return { prompt, asked };
}

function fakeCf(gateway: { id: string }, created = false, workerExists = false) {
	const ensureGateway = vi.fn().mockResolvedValue({ gateway, created });
	const workerExistsFn = vi.fn().mockResolvedValue(workerExists);
	return { ensureGateway, workerExists: workerExistsFn };
}

function fakeWrangler(existingSecrets: string[] = []) {
	const listSecrets = vi.fn().mockResolvedValue(new Set(existingSecrets));
	const bulkSecrets = vi.fn().mockResolvedValue(undefined);
	const deploy = vi.fn().mockResolvedValue({ stdout: "Deployed", url: "https://iris-lite-dev.example.workers.dev" });
	return { listSecrets, bulkSecrets, deploy };
}

function fakeClaim({ alreadyClaimed = false, link = "https://t.me/my_bot?start=abc123" } = {}) {
	const getSetupStatus = vi.fn().mockResolvedValue({ telegram: { owner: alreadyClaimed ? "claimed" : "unclaimed" } });
	const claimBot = vi.fn().mockResolvedValue({ link });
	const printClaimQr = vi.fn().mockResolvedValue(undefined);
	const pollUntilClaimed = vi.fn().mockResolvedValue({ telegram: { owner: "claimed" } });
	const checkBotToken = vi.fn().mockResolvedValue({ username: "my_bot" });
	return { getSetupStatus, claimBot, printClaimQr, pollUntilClaimed, checkBotToken };
}

const STANDARD_ANSWERS = [
	"acct-1", // account id
	"cf-tok-1", // Cloudflare API token
	"", // Worker name (default)
	"tg-tok-1", // Telegram bot token
	"anthropic", // model provider
	"anthropic-key-1", // model API key
	"", // model id (default)
];

describe("runInstall", () => {
	it("a fresh run generates both keys, sets every secret, creates the gateway, deploys, and claims the bot", async () => {
		const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
		const cf = fakeCf({ id: "iris-lite" }, true);
		const wrangler = fakeWrangler([]); // no secrets set yet
		const claim = fakeClaim();
		const log = vi.fn();

		const result = await runInstall({ prompt, cf, wrangler, claim, log });

		expect(cf.ensureGateway).toHaveBeenCalledWith("acct-1", "cf-tok-1");
		expect(wrangler.bulkSecrets).toHaveBeenCalledTimes(1);
		const secrets = wrangler.bulkSecrets.mock.calls[0][0];
		expect(secrets).toMatchObject({
			TELEGRAM_BOT_TOKEN: "tg-tok-1",
			IRIS_MODEL_PROVIDER: "anthropic",
			IRIS_MODEL_API_KEY: "anthropic-key-1",
		});
		expect(secrets).toHaveProperty("IRIS_API_TOKEN");
		expect(secrets).toHaveProperty("IRIS_ENCRYPTION_KEY");
		expect(secrets).not.toHaveProperty("IRIS_MODEL"); // left blank, so omitted
		expect(wrangler.deploy).toHaveBeenCalledTimes(1);
		expect(result.created).toBe(true);
		expect(result.apiToken).toBeTypeOf("string");
		expect(result.encryptionKey).toBeTypeOf("string");
		// the claim flow runs, authenticated with the freshly generated token
		expect(claim.getSetupStatus).toHaveBeenCalledWith("https://iris-lite-dev.example.workers.dev", result.apiToken);
		expect(claim.claimBot).toHaveBeenCalledWith("https://iris-lite-dev.example.workers.dev", result.apiToken);
		expect(claim.printClaimQr).toHaveBeenCalledWith("https://t.me/my_bot?start=abc123", log);
		expect(claim.pollUntilClaimed).toHaveBeenCalledTimes(1);
		expect(result.claimed).toBe(true);
		// printed once, immediately after generation
		expect(log.mock.calls.some((call) => String(call[0]).includes(result.apiToken as string))).toBe(true);
	});

	/**
	 * The actual regression test: a real live run found that a later step (the coordinator hit
	 * a transient post-deploy propagation delay, but a flaky network or a Telegram API hiccup
	 * are just as capable of it) can fail after a key is generated and set as a secret but
	 * before the old "print at the end" step ever ran - and Cloudflare secrets are write-only,
	 * so that key becomes permanently unrecoverable. Simulates a failure in the very next step
	 * after key generation (gateway creation) and confirms the key still reached the terminal.
	 */
	it("prints a freshly generated key immediately, before any step that could still fail and strand it", async () => {
		const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
		const cf = { ...fakeCf({ id: "iris-lite" }), ensureGateway: vi.fn().mockRejectedValue(new Error("simulated failure right after key generation")) };
		const wrangler = fakeWrangler([]);
		const claim = fakeClaim();
		const log = vi.fn();

		await expect(runInstall({ prompt, cf, wrangler, claim, log })).rejects.toThrow(/simulated failure/);

		expect(log.mock.calls.some((call) => String(call[0]).includes("IRIS_API_TOKEN (save this"))).toBe(true);
		expect(log.mock.calls.some((call) => String(call[0]).includes("IRIS_ENCRYPTION_KEY (save this"))).toBe(true);
	});

	it("skips claiming (already claimed) without calling claimBot again", async () => {
		const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
		const cf = fakeCf({ id: "iris-lite" }, true);
		const wrangler = fakeWrangler([]);
		const claim = fakeClaim({ alreadyClaimed: true });

		const result = await runInstall({ prompt, cf, wrangler, claim, log: vi.fn() });

		expect(claim.getSetupStatus).toHaveBeenCalledTimes(1);
		expect(claim.claimBot).not.toHaveBeenCalled();
		expect(result.claimed).toBe(true);
	});

	it("a second run keeps IRIS_API_TOKEN and IRIS_ENCRYPTION_KEY out of the bulk payload, and skips the claim check entirely (the token's value cannot be read back)", async () => {
		const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
		const cf = fakeCf({ id: "iris-lite" }, false); // already exists
		const wrangler = fakeWrangler(["IRIS_API_TOKEN", "IRIS_ENCRYPTION_KEY", "TELEGRAM_BOT_TOKEN"]);
		const claim = fakeClaim();
		const log = vi.fn();

		const result = await runInstall({ prompt, cf, wrangler, claim, log });

		const secrets = wrangler.bulkSecrets.mock.calls[0][0];
		expect(secrets).not.toHaveProperty("IRIS_API_TOKEN");
		expect(secrets).not.toHaveProperty("IRIS_ENCRYPTION_KEY");
		expect(result.apiToken).toBeUndefined();
		expect(result.encryptionKey).toBeUndefined();
		expect(result.created).toBe(false);
		expect(result.claimed).toBe(false);
		expect(claim.getSetupStatus).not.toHaveBeenCalled();
		expect(claim.claimBot).not.toHaveBeenCalled();
		// never printed, since nothing was generated
		expect(log.mock.calls.some((call) => String(call[0]).includes("IRIS_API_TOKEN (save this"))).toBe(false);
		expect(log.mock.calls.some((call) => String(call[0]).includes("cannot read its value back"))).toBe(true);
	});

	it("workers-ai needs no model API key, and does not prompt for one", async () => {
		const { prompt, asked } = fakePrompt(["acct-1", "cf-tok-1", "", "tg-tok-1", "workers-ai", ""]);
		const cf = fakeCf({ id: "iris-lite" }, true);
		const wrangler = fakeWrangler([]);
		const claim = fakeClaim();

		const result = await runInstall({ prompt, cf, wrangler, claim, log: vi.fn() });

		expect(asked).toHaveLength(6); // no "API key" prompt for workers-ai
		const secrets = wrangler.bulkSecrets.mock.calls[0][0];
		expect(secrets).not.toHaveProperty("IRIS_MODEL_API_KEY");
		expect(secrets.IRIS_MODEL_PROVIDER).toBe("workers-ai");
		expect(result.created).toBe(true);
	});

	it("rejects an unrecognized model provider before touching Cloudflare or wrangler at all", async () => {
		const { prompt } = fakePrompt(["acct-1", "cf-tok-1", "", "tg-tok-1", "made-up-provider"]);
		const cf = fakeCf({ id: "iris-lite" });
		const wrangler = fakeWrangler([]);
		const claim = fakeClaim();

		await expect(runInstall({ prompt, cf, wrangler, claim, log: vi.fn() })).rejects.toThrow(/unknown model provider/);
		expect(cf.ensureGateway).not.toHaveBeenCalled();
		expect(wrangler.bulkSecrets).not.toHaveBeenCalled();
	});

	describe("a bad Telegram bot token", () => {
		it.each([
			["a fresh install", []],
			["a re-run on a working install", ["IRIS_API_TOKEN", "IRIS_ENCRYPTION_KEY", "TELEGRAM_BOT_TOKEN"]],
		])("stops before anything is stored or deployed on %s", async (_name, existing) => {
			const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
			const cf = fakeCf({ id: "iris-lite" });
			const wrangler = fakeWrangler(existing);
			const claim = fakeClaim();
			claim.checkBotToken.mockRejectedValue(new Error("Telegram rejected this bot token (Unauthorized)."));

			await expect(runInstall({ prompt, cf, wrangler, claim, log: vi.fn() })).rejects.toThrow("Telegram rejected this bot token");

			expect(claim.checkBotToken).toHaveBeenCalledWith("tg-tok-1");
			expect(wrangler.listSecrets).not.toHaveBeenCalled();
			expect(cf.ensureGateway).not.toHaveBeenCalled();
			expect(wrangler.bulkSecrets).not.toHaveBeenCalled();
			expect(wrangler.deploy).not.toHaveBeenCalled();
		});

		it("trims a pasted token before checking and storing it", async () => {
			const { prompt } = fakePrompt(["acct-1", "cf-tok-1", "", "  tg-tok-1 \n", "workers-ai", ""]);
			const wrangler = fakeWrangler([]);
			const claim = fakeClaim();
			await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }), wrangler, claim, log: vi.fn() });
			expect(claim.checkBotToken).toHaveBeenCalledWith("tg-tok-1");
			expect(wrangler.bulkSecrets.mock.calls[0][0].TELEGRAM_BOT_TOKEN).toBe("tg-tok-1");
		});

		it("is checked in --dry-run too, since it only reads", async () => {
			const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
			const claim = fakeClaim();
			claim.checkBotToken.mockRejectedValue(new Error("Telegram rejected this bot token (Unauthorized)."));
			await expect(runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }), wrangler: fakeWrangler([]), claim, log: vi.fn(), dryRun: true })).rejects.toThrow("rejected");
		});
	});

	describe("Worker name", () => {
		const answers = (name: string, ...rest: string[]) => ["acct-1", "cf-tok-1", name, "tg-tok-1", "workers-ai", "", ...rest];

		it("defaults to iris-lite-dev, and names the team rule in the prompt", async () => {
			const { prompt, asked } = fakePrompt(answers(""));
			const wrangler = fakeWrangler([]);
			await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }), wrangler, claim: fakeClaim(), log: vi.fn() });
			expect(asked[2]).toContain("iris-lite-<person>-<thing>");
			expect(wrangler.listSecrets).toHaveBeenCalledWith("acct-1", "cf-tok-1", "iris-lite-dev");
			expect(wrangler.deploy).toHaveBeenCalledWith("acct-1", "cf-tok-1", "iris-lite-dev");
		});

		it("uses a typed name for the secrets and the deploy", async () => {
			const { prompt } = fakePrompt(answers("iris-lite-ann-test"));
			const wrangler = fakeWrangler([]);
			await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }), wrangler, claim: fakeClaim(), log: vi.fn() });
			expect(wrangler.bulkSecrets.mock.calls[0][3]).toBe("iris-lite-ann-test");
			expect(wrangler.deploy).toHaveBeenCalledWith("acct-1", "cf-tok-1", "iris-lite-ann-test");
		});

		it("takes the --name flag without asking", async () => {
			const { prompt, asked } = fakePrompt(["acct-1", "cf-tok-1", "tg-tok-1", "workers-ai", ""]);
			const wrangler = fakeWrangler([]);
			await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }), wrangler, claim: fakeClaim(), log: vi.fn(), workerName: "iris-lite-bob-x" });
			expect(asked).toHaveLength(5);
			expect(wrangler.deploy).toHaveBeenCalledWith("acct-1", "cf-tok-1", "iris-lite-bob-x");
		});

		it.each(["Iris_Lite", "has space", "a".repeat(64), "-lead", "trail-"])("rejects %j before touching anything", async (name) => {
			const { prompt } = fakePrompt(answers(name));
			const cf = fakeCf({ id: "iris-lite" });
			const wrangler = fakeWrangler([]);
			await expect(runInstall({ prompt, cf, wrangler, claim: fakeClaim(), log: vi.fn() })).rejects.toThrow(/invalid Worker name/);
			expect(cf.workerExists).not.toHaveBeenCalled();
			expect(wrangler.listSecrets).not.toHaveBeenCalled();
		});

		it("asks before replacing an existing Worker, straight after the name and before the other questions", async () => {
			const stop = fakePrompt(answers("", "n"));
			const wrangler = fakeWrangler([]);
			await expect(runInstall({ prompt: stop.prompt, cf: fakeCf({ id: "iris-lite" }, false, true), wrangler, claim: fakeClaim(), log: vi.fn() })).rejects.toThrow(/already exists/);
			expect(stop.asked).toHaveLength(4); // account id, token, name, confirmation
			expect(stop.asked[3]).toContain("already exists on this account");
			expect(wrangler.bulkSecrets).not.toHaveBeenCalled();

			const go = fakePrompt(["acct-1", "cf-tok-1", "", "y", "tg-tok-1", "workers-ai", ""]);
			const wrangler2 = fakeWrangler([]);
			await runInstall({ prompt: go.prompt, cf: fakeCf({ id: "iris-lite" }, false, true), wrangler: wrangler2, claim: fakeClaim(), log: vi.fn() });
			expect(wrangler2.deploy).toHaveBeenCalledTimes(1);
		});

		it("asks even on a re-run of a Worker it set up itself, since it cannot tell whose it is", async () => {
			const { prompt, asked } = fakePrompt(["acct-1", "cf-tok-1", "", "y", "tg-tok-1", "workers-ai", ""]);
			const wrangler = fakeWrangler(["IRIS_API_TOKEN", "IRIS_ENCRYPTION_KEY"]);
			await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }, false, true), wrangler, claim: fakeClaim(), log: vi.fn() });
			expect(asked[3]).toContain("already exists on this account");
			expect(wrangler.deploy).toHaveBeenCalledTimes(1);
		});

		it("asks nothing extra when no Worker has that name", async () => {
			const { prompt, asked } = fakePrompt(answers(""));
			await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }), wrangler: fakeWrangler([]), claim: fakeClaim(), log: vi.fn() });
			expect(asked).toHaveLength(6);
		});
	});

	describe("workerNameFlag", () => {
		it("reads --name <worker> and --name=<worker>", () => {
			expect(workerNameFlag(["--name", "a-b"])).toBe("a-b");
			expect(workerNameFlag(["--name=a-b"])).toBe("a-b");
			expect(workerNameFlag(["--dry-run"])).toBeUndefined();
		});

		it.each([["--name"], ["--name", "--dry-run"], ["--name="]])("throws when the value is missing: %j", (...argv) => {
			expect(() => workerNameFlag(argv)).toThrow("missing value for --name");
		});
	});

	describe("--dry-run", () => {
		it("touches no mutating call, including the claim flow, but still reports what it would do", async () => {
			const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
			const cf = fakeCf({ id: "iris-lite" });
			const wrangler = fakeWrangler([]);
			const claim = fakeClaim();
			const log = vi.fn();

			const result = await runInstall({ prompt, cf, wrangler, claim, log, dryRun: true });

			expect(cf.ensureGateway).not.toHaveBeenCalled();
			expect(wrangler.bulkSecrets).not.toHaveBeenCalled();
			expect(wrangler.deploy).not.toHaveBeenCalled();
			expect(claim.claimBot).not.toHaveBeenCalled();
			expect(wrangler.listSecrets).toHaveBeenCalledTimes(1); // read-only, fine to still check
			expect(result.dryRun).toBe(true);
			expect(log.mock.calls.some((call) => String(call[0]).includes("--dry-run"))).toBe(true);
		});
	});
});
