import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { redactKnownSecrets } from "@irisworks/iris-runtime/redact";
import { fetchWithService, SERVICES, type SecretReader } from "../tools/service-fetch";

export interface SecretListing {
	list(): Promise<{ name: string; proxyOnly: boolean; agentReadable: boolean; decryptable: boolean }[]>;
}

const MAX_BODY_CHARS = 20_000;
const text = (t: string) => ({ output: [{ type: "text" as const, text: t }] });

/** Masks every registered secret value in a tool's text output, so it never reaches the transcript. */
export function redactTool<T extends ToolRegistration<any, any, any>>(tool: T): T {
	return {
		...tool,
		execute: async (...args: Parameters<T["execute"]>) => {
			const result = await (tool.execute as (...a: unknown[]) => Promise<{ output?: { type: string; text?: string }[] }>)(...args);
			if (!Array.isArray(result.output)) return result;
			return { ...result, output: result.output.map((p) => (p.type === "text" && p.text !== undefined ? { ...p, text: redactKnownSecrets(p.text) } : p)) };
		},
	} as T;
}

/** Names and flags only - there is no way for the model to read a value through this. */
export function secretsTool(secrets: SecretListing) {
	return defineTool({
		name: "secrets",
		description:
			"List which secrets are stored (names and flags only, never values) and which services you can call with service_fetch. A secret that is missing is set by the user with PUT /secrets/<name>; there is no UI.",
		parameters: obj({}),
		execute: async () => {
			const stored = await secrets.list();
			const names = new Set(stored.filter((s) => s.decryptable).map((s) => s.name));
			return text(
				[
					...(stored.length
						? stored.map(
								(s) =>
									`${s.name} | proxyOnly: ${s.proxyOnly} | agentReadable: ${s.agentReadable} | decryptable: ${s.decryptable}` +
									(s.decryptable ? "" : " - cannot be used until it is entered again with PUT /secrets/" + s.name),
							)
						: ["No secrets are stored."]),
					"Services: " + Object.entries(SERVICES).map(([n, s]) => `${n} (${names.has(s.secret) ? "ready" : `needs ${s.secret}`})`).join(", "),
				].join("\n"),
			);
		},
	});
}

/** Calls a bundled service with its stored credential; the value is injected here and never shown. */
export function serviceFetchTool(secrets: SecretReader) {
	return defineTool({
		name: "service_fetch",
		description:
			"Call a bundled service's API with its stored credential added for you (you never see it). service: a name from the secrets tool; path: starts with /, e.g. /user; method defaults to GET; body is sent as is (set content-type in headers).",
		parameters: obj({ service: str(), path: str(), method: opt(oneOf(["GET", "POST", "PUT", "PATCH", "DELETE"] as const)), headers: opt(str()), body: opt(str()) }),
		execute: async ({ service, path, method, headers, body }) => {
			let parsed: Record<string, string> | undefined;
			try {
				parsed = headers ? (JSON.parse(headers) as Record<string, string>) : undefined;
			} catch {
				throw new Error("headers must be a JSON object, e.g. {\"content-type\": \"application/json\"}");
			}
			const response = await fetchWithService(secrets, service, path, { method: method ?? "GET", headers: parsed, body });
			// Masked before the cut: a value split by the cut would no longer match.
			const out = redactKnownSecrets(await response.text()).slice(0, MAX_BODY_CHARS);
			return text(`${response.status} ${response.statusText}\n${out}`);
		},
	});
}
