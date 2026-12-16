import { afterEach, describe, expect, it, vi } from "vitest";
import { getLatestVersion } from "../../src/tools/npm-registry";

afterEach(() => vi.unstubAllGlobals());

function fakeWorkspace() {
	const settings = new Map<string, unknown>();
	return { getSetting: async (k: string) => settings.get(k), setSetting: async (k: string, v: unknown) => void settings.set(k, v), settings };
}

describe("getLatestVersion", () => {
	it("asks the registry and caches the version it gets back", async () => {
		const calls: string[] = [];
		vi.stubGlobal("fetch", async (url: string) => {
			calls.push(url);
			return Response.json({ version: "1.2.3" });
		});
		const ws = fakeWorkspace();
		expect(await getLatestVersion(ws)).toBe("1.2.3");
		expect(calls).toEqual(["https://registry.npmjs.org/%40irisworks%2Firis-lite/latest"]);
		expect(ws.settings.get("npm_latest_version_cache")).toMatchObject({ version: "1.2.3" });

		// A second call within the TTL does not hit the registry again.
		expect(await getLatestVersion(ws)).toBe("1.2.3");
		expect(calls).toHaveLength(1);
	});

	it("reports null, and caches it, when the registry says the package does not exist (404)", async () => {
		vi.stubGlobal("fetch", async () => new Response("not found", { status: 404 }));
		const ws = fakeWorkspace();
		expect(await getLatestVersion(ws)).toBeNull();
		expect(ws.settings.get("npm_latest_version_cache")).toMatchObject({ version: null });
	});

	it("reports null without caching on a network failure, so the next call retries", async () => {
		let attempts = 0;
		vi.stubGlobal("fetch", async () => {
			attempts++;
			throw new Error("network down");
		});
		const ws = fakeWorkspace();
		expect(await getLatestVersion(ws)).toBeNull();
		expect(ws.settings.has("npm_latest_version_cache")).toBe(false);
		expect(await getLatestVersion(ws)).toBeNull();
		expect(attempts).toBe(2);
	});

	it("reports null without caching on an unexpected status (e.g. a 500)", async () => {
		vi.stubGlobal("fetch", async () => new Response("oops", { status: 500 }));
		const ws = fakeWorkspace();
		expect(await getLatestVersion(ws)).toBeNull();
		expect(ws.settings.has("npm_latest_version_cache")).toBe(false);
	});

	it("re-fetches once the cached answer's TTL has passed", async () => {
		vi.useFakeTimers();
		let version = "1.0.0";
		vi.stubGlobal("fetch", async () => Response.json({ version }));
		const ws = fakeWorkspace();
		expect(await getLatestVersion(ws)).toBe("1.0.0");

		version = "2.0.0";
		vi.advanceTimersByTime(6 * 60 * 60 * 1000 + 1);
		expect(await getLatestVersion(ws)).toBe("2.0.0");
		vi.useRealTimers();
	});
});
