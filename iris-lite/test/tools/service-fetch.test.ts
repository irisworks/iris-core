import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { redactKnownSecrets } from "@irisworks/iris-runtime/redact";
import { fetchWithService, SERVICES } from "../../src/tools/service-fetch";

const VALUE = "sk-live-0123456789";
const secrets = { get: async (name: string) => (name === "GITHUB-TOKEN" || name === "IRIS-SLACK-BOT-TOKEN" ? VALUE : undefined) };
const ok = () => vi.fn(async (_u: unknown, _i?: RequestInit) => new Response("ok"));

describe("fetchWithService", () => {
	it("mirrors core's bundled services", () => {
		// Read as text: importing core's module would pull its dependencies into this package's typecheck.
		const source = readFileSync(join(import.meta.dirname, "../../../iris-runtime/src/broker/services.ts"), "utf8");
		const block = source.slice(source.indexOf("BUNDLED_SERVICES"), source.indexOf("};", source.indexOf("BUNDLED_SERVICES")));
		const entries = [...block.matchAll(/(\S+): \{\s*upstream: "([^"]+)",\s*secret: "([^"]+)",\s*headers: \{ ("?[\w-]+"?): "([^"]+)" \}/g)];
		expect(entries.map(([, n, upstream, secret, h, t]) => [n, { upstream, secret, headers: { [h.replaceAll('"', "")]: t } }])).toEqual(Object.entries(SERVICES));
	});

	it("fills the {value} template, overrides caller headers, and does not follow redirects", async () => {
		const fetcher = ok();
		await fetchWithService(secrets, "github", "/repos/x/y?per_page=1", { headers: { Authorization: "Bearer attacker", accept: "x" } }, fetcher);
		const [url, init] = fetcher.mock.calls[0];
		expect(String(url)).toBe("https://api.github.com/repos/x/y?per_page=1");
		expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${VALUE}`);
		expect(new Headers(init?.headers).get("accept")).toBe("x");
		expect(init?.redirect).toBe("manual");
	});

	it("registers the value so it is redacted afterwards", async () => {
		await fetchWithService(secrets, "github", "/user", {}, ok());
		expect(redactKnownSecrets(`token ${VALUE}!`)).toBe("token [REDACTED-SECRET]!");
	});

	it("only reaches the service's own upstream", async () => {
		const fetcher = ok();
		for (const path of ["//evil.com/x", "https://evil.com", "@evil.com", "\\evil.com", "user"]) {
			await expect(fetchWithService(secrets, "github", path, {}, fetcher)).rejects.toThrow();
		}
		await expect(fetchWithService(secrets, "slack", "/../oauth", {}, fetcher)).rejects.toThrow(/leaves/); // slack's upstream has a path
		await expect(fetchWithService(secrets, "nope", "/x", {}, fetcher)).rejects.toThrow(/Unknown service/);
		await expect(fetchWithService(secrets, "toString", "/x", {}, fetcher)).rejects.toThrow(/Unknown service/);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("says how to set a missing secret", async () => {
		await expect(fetchWithService(secrets, "resend", "/emails", {}, ok())).rejects.toThrow("PUT /secrets/RESEND-API-KEY");
	});
});
