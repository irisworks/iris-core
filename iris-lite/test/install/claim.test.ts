import { describe, expect, it, vi } from "vitest";
import { claimBot, getSetupStatus, pollUntilClaimed } from "../../scripts/install/claim.mjs";

function fakeFetch(responses: { ok?: boolean; status?: number; body: unknown }[]) {
	const calls: { url: string; headers?: Record<string, string> }[] = [];
	const fetchImpl = vi.fn((url: string, options?: { headers?: Record<string, string> }) => {
		calls.push({ url, headers: options?.headers });
		const response = responses.shift();
		if (!response) throw new Error(`fakeFetch: no response queued for ${url}`);
		return Promise.resolve({ ok: response.ok ?? true, status: response.status ?? 200, json: async () => response.body });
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
});

describe("getSetupStatus", () => {
	it("returns the status body", async () => {
		const { fetchImpl } = fakeFetch([{ body: { telegram: { owner: "claimed" } } }]);
		await expect(getSetupStatus(URL, "tok-1", fetchImpl)).resolves.toEqual({ telegram: { owner: "claimed" } });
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
