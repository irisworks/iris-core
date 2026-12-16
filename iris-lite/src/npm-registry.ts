const PACKAGE_NAME = "@irisworks/iris-lite";
const CACHE_SETTING = "npm_latest_version_cache";
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

interface Cache {
	version: string | null;
	fetchedAt: number;
}

interface SettingsStore {
	getSetting(key: string): unknown;
	setSetting(key: string, value: unknown): unknown;
}

/**
 * The latest @irisworks/iris-lite version on the public npm registry, for /setup/status. Cached in
 * settings for a few hours so the route does not hit the registry on every call. A registry failure
 * (network error, timeout, an unexpected status other than 404) returns null for this call without
 * touching the cache, so an outage does not get stuck reporting null - the next call past the TTL
 * tries again. A confirmed 404 (not published) is itself cached, since that is a stable answer.
 */
export async function getLatestVersion(ws: SettingsStore): Promise<string | null> {
	const cached = (await ws.getSetting(CACHE_SETTING)) as Cache | undefined;
	if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.version;

	try {
		const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(PACKAGE_NAME)}/latest`);
		if (response.status === 404) {
			await ws.setSetting(CACHE_SETTING, { version: null, fetchedAt: Date.now() } satisfies Cache);
			return null;
		}
		if (!response.ok) return null;
		const body = (await response.json()) as { version?: unknown };
		if (typeof body.version !== "string") return null;
		await ws.setSetting(CACHE_SETTING, { version: body.version, fetchedAt: Date.now() } satisfies Cache);
		return body.version;
	} catch {
		return null;
	}
}
