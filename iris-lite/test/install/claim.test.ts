import { describe, expect, it, vi } from "vitest";
import { checkBotToken, claimBot, getSetupStatus, pollUntilClaimed } from "../../scripts/install/claim.mjs";

function fakeFetch(responses: { ok?: boolean; status?: number; body?: unknown; nonJson?: boolean }[]) {
	const calls: { url: string; headers?: Record<string, string> }[] = [];
	const fetchImpl = vi.fn((url: string, options?: { headers?: Record<string, string> }) => {
		calls.push({ url, headers: options?.headers });
		const response = responses.shift();
		if (!response) throw new Error(`fakeFetch: no response queued for ${url}`);
		const json = response.nonJson
			? async () => {
					// the exact failure a real post-deploy propagation delay produced: an HTML error
					// page where JSON was expected, which `JSON.parse` (and so `Response.json()`) rejects.
					throw new SyntaxError(`Unexpected token '<', "<!DOCTYPE "... is not valid JSON`);
				}
			: async () => response.body;
		return Promise.resolve({ ok: response.ok ?? true, status: response.status ?? 200, json });
	}) as unknown as typeof fetch;
	return { fetchImpl, calls };
}

const URL = "https://iris-lite-dev.example.workers.dev";

describe("claimBot", () => {
	it("POSTs with the bearer token and returns the claim link", async () => {
		const { fetchImpl, calls } = fakeFetch([{ body: { link: "https://t.me/my_bot?start=abc" } }]);
		await expect(claimBot(URL, "tok-1", fetchImpl)).resolves.toEqual({ link: "https://t.me/my_bot?start=abc" });
		expect(calls[0].url).toBe(`${URL}/telegram/claim`);
		expect(calls[0].headers?.Authorization).toBe("Bearer tok-1");
	});

	it("surfaces the route's own error message on failure", async () => {
		const { fetchImpl } = fakeFetch([{ ok: false, status: 409, body: { error: { message: "the bot is already claimed" } } }]);
		await expect(claimBot(URL, "tok-1", fetchImpl)).rejects.toThrow(/already claimed/);
	});

	/**
	 * The actual regression test: a real live-account run found that the very first request
	 * right after a brand-new Worker's first deploy can transiently hit Cloudflare's edge
	 * before the deploy has fully propagated, getting back an HTML error page (reproduced:
	 * a `<!DOCTYPE ...>` body) instead of routing to the Worker - crashing `response.json()`
	 * with "Unexpected token '<' ... is not valid JSON" instead of retrying. A second attempt
	 * moments later succeeded once the Worker was warm.
	 */
	it("retries past a transient non-JSON response (a post-deploy propagation delay), then succeeds", async () => {
		const { fetchImpl, calls } = fakeFetch([{ nonJson: true }, { nonJson: true }, { body: { link: "https://t.me/my_bot?start=abc" } }]);
		const sleep = vi.fn().mockResolvedValue(undefined);
		await expect(claimBot(URL, "tok-1", fetchImpl, { delayMs: 1, sleep })).resolves.toEqual({ link: "https://t.me/my_bot?start=abc" });
		expect(calls).toHaveLength(3);
		expect(sleep).toHaveBeenCalledTimes(2);
	});

	it("gives up after exhausting its retries against a non-JSON response that never resolves", async () => {
		const { fetchImpl } = fakeFetch([{ nonJson: true }, { nonJson: true }, { nonJson: true }]);
		const sleep = vi.fn().mockResolvedValue(undefined);
		await expect(claimBot(URL, "tok-1", fetchImpl, { attempts: 3, delayMs: 1, sleep })).rejects.toThrow(/non-JSON response/);
	});

	it("attaches the HTTP status to the error it throws", async () => {
		const { fetchImpl } = fakeFetch([{ ok: false, status: 401, body: { error: { message: "invalid bearer token" } } }]);
		await expect(claimBot(URL, "tok-1", fetchImpl)).rejects.toMatchObject({ status: 401 });
	});

	it("does not retry a well-formed JSON error response - retrying could never fix a real error", async () => {
		const { fetchImpl, calls } = fakeFetch([{ ok: false, status: 401, body: { error: { message: "invalid bearer token" } } }]);
		const sleep = vi.fn();
		await expect(claimBot(URL, "tok-1", fetchImpl, { sleep })).rejects.toThrow(/invalid bearer token/);
		expect(calls).toHaveLength(1);
		expect(sleep).not.toHaveBeenCalled();
	});
});

describe("getSetupStatus", () => {
	it("returns the status body", async () => {
		const { fetchImpl } = fakeFetch([{ body: { telegram: { owner: "claimed" } } }]);
		await expect(getSetupStatus(URL, "tok-1", fetchImpl)).resolves.toEqual({ telegram: { owner: "claimed" } });
	});

	it("attaches the HTTP status to the error it throws", async () => {
		const { fetchImpl } = fakeFetch([{ ok: false, status: 403, body: { error: { message: "forbidden" } } }]);
		await expect(getSetupStatus(URL, "tok-1", fetchImpl)).rejects.toMatchObject({ status: 403 });
	});

	it("also retries past a transient non-JSON response, same as claimBot", async () => {
		const { fetchImpl } = fakeFetch([{ nonJson: true }, { body: { telegram: { owner: "unclaimed" } } }]);
		const sleep = vi.fn().mockResolvedValue(undefined);
		await expect(getSetupStatus(URL, "tok-1", fetchImpl, { delayMs: 1, sleep })).resolves.toEqual({ telegram: { owner: "unclaimed" } });
		expect(sleep).toHaveBeenCalledTimes(1);
	});
});

describe("pollUntilClaimed", () => {
	it("returns as soon as the status shows claimed", async () => {
		const { fetchImpl } = fakeFetch([{ body: { telegram: { owner: "unclaimed" } } }, { body: { telegram: { owner: "claimed" } } }]);
		const sleep = vi.fn().mockResolvedValue(undefined);
		const status = await pollUntilClaimed(URL, "tok-1", { fetchImpl, sleep, intervalMs: 1 });
		expect(status.telegram.owner).toBe("claimed");
		expect(sleep).toHaveBeenCalledTimes(1);
	});

	it("times out if it never becomes claimed", async () => {
		const { fetchImpl } = fakeFetch([{ body: { telegram: { owner: "unclaimed" } } }, { body: { telegram: { owner: "unclaimed" } } }]);
		const sleep = vi.fn().mockResolvedValue(undefined);
		let now = 0;
		vi.spyOn(Date, "now").mockImplementation(() => {
			now += 1000;
			return now;
		});
		await expect(pollUntilClaimed(URL, "tok-1", { fetchImpl, sleep, timeoutMs: 1500 })).rejects.toThrow(/timed out/);
		vi.restoreAllMocks();
	});
});

describe("checkBotToken", () => {
	it("returns the bot's username for a real token", async () => {
		const { fetchImpl, calls } = fakeFetch([{ body: { ok: true, result: { username: "my_bot" } } }]);
		expect(await checkBotToken("123:abc", fetchImpl)).toEqual({ username: "my_bot" });
		expect(calls[0].url).toBe("https://api.telegram.org/bot123:abc/getMe");
	});

	it("rejects a token Telegram refuses, with Telegram's reason and without the token", async () => {
		const { fetchImpl } = fakeFetch([{ ok: false, status: 401, body: { ok: false, description: "Unauthorized" } }]);
		const error = await checkBotToken("123:secretvalue", fetchImpl).catch((e) => e);
		expect(error.message).toContain("Telegram rejected this bot token (Unauthorized)");
		expect(error.message).toContain("Nothing was changed");
		expect(error.message).not.toContain("secretvalue");
	});

	it("does not call a token wrong when Telegram is down or rate limiting", async () => {
		for (const status of [429, 502]) {
			const { fetchImpl } = fakeFetch([{ ok: false, status, nonJson: true }]); // a proxy's HTML error page, not Telegram's JSON
			const error = await checkBotToken("123:abc", fetchImpl).catch((e) => e);
			expect(error.message).toContain(`Telegram answered ${status}`);
			expect(error.message).toContain("try again");
			expect(error.message).not.toContain("rejected");
		}
	});

	it("gives up after 10 seconds instead of hanging", async () => {
		const { fetchImpl } = fakeFetch([{ body: { ok: true, result: {} } }]);
		await checkBotToken("123:abc", fetchImpl);
		const [, options] = (fetchImpl as unknown as { mock: { calls: [string, { signal: AbortSignal }][] } }).mock.calls[0];
		expect(options.signal).toBeInstanceOf(AbortSignal);
	});

	it("scrubs the token out of a network error that quotes the URL", async () => {
		const fetchImpl = vi.fn().mockRejectedValue(new TypeError("Failed to parse URL from https://api.telegram.org/bot123:secretvalue/getMe")) as unknown as typeof fetch;
		const error = await checkBotToken("123:secretvalue", fetchImpl).catch((e) => e);
		expect(error.message).toContain("could not reach Telegram");
		expect(error.message).not.toContain("secretvalue");
	});

	it("says so when Telegram cannot be reached, without the token", async () => {
		const fetchImpl = vi.fn().mockRejectedValue(new Error("fetch failed")) as unknown as typeof fetch;
		const error = await checkBotToken("123:secretvalue", fetchImpl).catch((e) => e);
		expect(error.message).toContain("could not reach Telegram");
		expect(error.message).not.toContain("secretvalue");
	});
});
