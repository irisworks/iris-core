import { describe, expect, it, vi } from "vitest";
import { createGateway, ensureGateway, listGateways, workerExists } from "../../scripts/install/cloudflare.mjs";

function fakeFetch(responses: { status?: number; body: unknown }[]) {
	const calls: { url: string; method: string; body?: BodyInit; headers?: Record<string, string> }[] = [];
	const fetchImpl = vi.fn((url: string, options?: { method?: string; body?: BodyInit; headers?: Record<string, string> }) => {
		calls.push({ url, method: options?.method ?? "GET", body: options?.body, headers: options?.headers });
		const response = responses.shift();
		if (!response) throw new Error(`fakeFetch: no response queued for ${url}`);
		return Promise.resolve({ status: response.status ?? 200, statusText: "", json: async () => response.body });
	}) as unknown as typeof fetch;
	return { fetchImpl, calls };
}

describe("listGateways", () => {
	it("sends the bearer token and returns the result array", async () => {
		const { fetchImpl, calls } = fakeFetch([{ body: { success: true, result: [{ id: "iris-lite" }] } }]);
		await expect(listGateways("acct-1", "tok-1", fetchImpl)).resolves.toEqual([{ id: "iris-lite" }]);
		expect(calls[0].url).toBe("https://api.cloudflare.com/client/v4/accounts/acct-1/ai-gateway/gateways");
		expect(calls[0].headers?.Authorization).toBe("Bearer tok-1");
	});

	it("throws Cloudflare's own error message on a failed response", async () => {
		const { fetchImpl } = fakeFetch([{ body: { success: false, errors: [{ message: "Invalid token" }] } }]);
		await expect(listGateways("acct-1", "tok-1", fetchImpl)).rejects.toThrow(/Invalid token/);
	});
});

describe("createGateway", () => {
	it("sends exactly the six fields the API actually requires", async () => {
		const { fetchImpl, calls } = fakeFetch([{ body: { success: true, result: { id: "iris-lite" } } }]);
		await createGateway("acct-1", "tok-1", "iris-lite", fetchImpl);
		expect(calls[0].method).toBe("POST");
		expect(JSON.parse(calls[0].body as string)).toEqual({
			id: "iris-lite",
			cache_ttl: 0,
			cache_invalidate_on_update: false,
			collect_logs: true,
			rate_limiting_interval: 0,
			rate_limiting_limit: 0,
		});
	});
});

describe("ensureGateway", () => {
	it("does not create one that already exists by this id", async () => {
		const { fetchImpl, calls } = fakeFetch([{ body: { success: true, result: [{ id: "iris-lite" }, { id: "default" }] } }]);
		const result = await ensureGateway("acct-1", "tok-1", "iris-lite", fetchImpl);
		expect(result).toEqual({ gateway: { id: "iris-lite" }, created: false });
		expect(calls).toHaveLength(1); // the list call only - no create
	});

	it("creates one when none by this id exists yet", async () => {
		const { fetchImpl, calls } = fakeFetch([
			{ body: { success: true, result: [{ id: "default" }] } },
			{ body: { success: true, result: { id: "iris-lite" } } },
		]);
		const result = await ensureGateway("acct-1", "tok-1", "iris-lite", fetchImpl);
		expect(result).toEqual({ gateway: { id: "iris-lite" }, created: true });
		expect(calls).toHaveLength(2);
		expect(calls[1].method).toBe("POST");
	});
});

describe("workerExists", () => {
	it("is true only when a script by exactly this name is on the account", async () => {
		const result = { success: true, result: [{ id: "iris-lite-ann-test" }, { id: "other" }] };
		const { fetchImpl, calls } = fakeFetch([{ body: result }, { body: result }]);
		await expect(workerExists("acct-1", "tok-1", "iris-lite-ann-test", fetchImpl)).resolves.toBe(true);
		await expect(workerExists("acct-1", "tok-1", "iris-lite-ann", fetchImpl)).resolves.toBe(false);
		expect(calls[0].url).toBe("https://api.cloudflare.com/client/v4/accounts/acct-1/workers/scripts");
	});
});
