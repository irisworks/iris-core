import { describe, expect, it, vi } from "vitest";
import { redactKnownSecrets } from "@irisworks/iris-runtime/redact";
import { fetchWithService } from "../../src/tools/service-fetch";

const VALUE = "sk-live-0123456789";
const secrets = { get: async (name: string) => (name === "GITHUB-TOKEN" || name === "IRIS-SLACK-BOT-TOKEN" ? VALUE : undefined) };
const ok = () => vi.fn(async (_u: unknown, _i?: RequestInit) => new Response("ok"));

describe("fetchWithService", () => {
	it("fills the {value} template, overrides caller headers, and does not follow redirects", async () => {
		const fetcher = ok();
		await fetchWithService(secrets, "github", "/repos/x/y?per_page=1", { headers: { Authorization: "Bearer attacker", accept: "x" } }, fetcher);
		const [url, init] = fetcher.mock.calls[0];
		expect(String(url)).toBe("https://api.github.com/repos/x/y?per_page=1");
		expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${VALUE}`);
		expect(new Headers(init?.headers).get("accept")).toBe("x");
		expect(init?.redirect).toBe("manual");
	});

	// IRIS-332: GitHub's API refuses any request with no User-Agent (403, "Please make sure your
	// request has a User-Agent header"), so the first call always failed until the model added one
	// itself. github now sends a default; a caller-supplied one is still overridden, same as every
	// other injected header, so a hostile caller can't swap it for something misleading either.
	it("sends a default User-Agent to github, overriding any caller value", async () => {
		const fetcher = ok();
		await fetchWithService(secrets, "github", "/user", { headers: { "User-Agent": "attacker" } }, fetcher);
		const [, init] = fetcher.mock.calls[0];
		expect(new Headers(init?.headers).get("user-agent")).toBe("Iris (+https://github.com/irisworks/iris-core)");
	});

	it("does not send a User-Agent to services that never asked for one", async () => {
		const fetcher = ok();
		await fetchWithService(secrets, "slack", "/auth.test", {}, fetcher);
		const [, init] = fetcher.mock.calls[0];
		expect(new Headers(init?.headers).get("user-agent")).toBeNull();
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
