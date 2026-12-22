import { registerSecretValue } from "@irisworks/iris-runtime/redact";

export interface GatewayService {
	upstream: string;
	secret: string;
	headers: Record<string, string>;
}

// Mirrors BUNDLED_SERVICES in core's broker/services.ts (test/service-fetch.test.ts fails if they drift): that
// module is not an export of @irisworks/iris-runtime and reads the filesystem, which a Worker has not got.
export const SERVICES: Record<string, GatewayService> = {
	resend: { upstream: "https://api.resend.com", secret: "RESEND-API-KEY", headers: { Authorization: "Bearer {value}" } },
	github: { upstream: "https://api.github.com", secret: "GITHUB-TOKEN", headers: { Authorization: "Bearer {value}", "User-Agent": "Iris (+https://github.com/irisworks/iris-core)" } },
	anthropic: { upstream: "https://api.anthropic.com", secret: "ANTHROPIC-API-KEY", headers: { "x-api-key": "{value}" } },
	openai: { upstream: "https://api.openai.com", secret: "OPENAI-API-KEY", headers: { Authorization: "Bearer {value}" } },
	slack: { upstream: "https://slack.com/api", secret: "IRIS-SLACK-BOT-TOKEN", headers: { Authorization: "Bearer {value}" } },
	deepseek: { upstream: "https://api.deepseek.com", secret: "DEEPSEEK-API-KEY", headers: { Authorization: "Bearer {value}" } },
	mistral: { upstream: "https://api.mistral.ai", secret: "MISTRAL-API-KEY", headers: { Authorization: "Bearer {value}" } },
	perplexity: { upstream: "https://api.perplexity.ai", secret: "PERPLEXITY-API-KEY", headers: { Authorization: "Bearer {value}" } },
};

export interface SecretReader {
	get(name: string): Promise<string | undefined>;
}

/** What to tell the user when a secret is missing: there is no UI, only the API. */
export const setSecretHint = (name: string) => `Secret ${name} is not set. Ask the user to set it with PUT /secrets/${name} (body {"value": "...", "proxyOnly": true}).`;

/**
 * Calls a bundled service with its stored secret filled into the headers. The value is registered for redaction and
 * never leaves this function except in the request. Only the service's own upstream is reachable: `path` is joined
 * onto it and must stay under it, and redirects are not followed (a redirect would carry the headers to another host).
 * Caller headers cannot override the injected ones.
 */
export async function fetchWithService(
	secrets: SecretReader,
	service: string,
	path: string,
	init: RequestInit = {},
	fetcher: typeof fetch = fetch,
): Promise<Response> {
	const entry = Object.hasOwn(SERVICES, service) ? SERVICES[service] : undefined;
	if (!entry) throw new Error(`Unknown service "${service}". Known: ${Object.keys(SERVICES).join(", ")}.`);
	if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) throw new Error("path must start with a single /");
	const base = new URL(entry.upstream);
	const url = new URL(base.origin + base.pathname.replace(/\/$/, "") + path);
	if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname.replace(/\/$/, "") + "/")) {
		throw new Error("path leaves the service's upstream");
	}
	const value = await secrets.get(entry.secret);
	if (value === undefined) throw new Error(setSecretHint(entry.secret));
	registerSecretValue(value);
	const headers = new Headers(init.headers);
	for (const [name, template] of Object.entries(entry.headers)) headers.set(name, template.replaceAll("{value}", value));
	return fetcher(url, { ...init, headers, redirect: "manual" });
}
