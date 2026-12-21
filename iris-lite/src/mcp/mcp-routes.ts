import { isPublicHost } from "../http/public-host";
import { readCapped } from "../http/body";
import type { Env } from "../env";
import { errorResponse } from "../http/errors";
import { MCP_SERVER_NAME_RE, mcpHeaderSecretName } from "./mcp-store";

export const MCP_SERVERS_PATH = "/mcp/servers";
export const MCP_SERVER_ITEM_PATH = /^\/mcp\/servers\/([^/]+)$/;

const MAX_MCP_BODY_BYTES = 16_000;
const MAX_HEADERS = 16;

const workspace = (env: Env) => env.IRIS_WORKSPACE.getByName("workspace");

export async function mcpServersCollection(request: Request, env: Env, id: string): Promise<Response> {
	if (request.method !== "GET") return errorResponse(405, "method_not_allowed", "use GET", id);
	// url and header names only - never a header's value.
	const servers = await workspace(env).listMcpServers();
	return Response.json({ servers: servers.map(({ name, url, headers, createdAt, updatedAt }) => ({ name, url, headerNames: Object.keys(headers), createdAt, updatedAt })) });
}

export async function mcpServerItem(request: Request, env: Env, id: string, name: string): Promise<Response> {
	if (!MCP_SERVER_NAME_RE.test(name)) return errorResponse(400, "bad_request", "invalid server name", id);
	if (request.method === "PUT") return putMcpServer(request, env, id, name);
	if (request.method === "DELETE") {
		return (await workspace(env).deleteMcpServer(name)) ? Response.json({ ok: true }) : errorResponse(404, "not_found", "server not found", id);
	}
	return errorResponse(405, "method_not_allowed", "use PUT or DELETE", id);
}

async function putMcpServer(request: Request, env: Env, id: string, name: string): Promise<Response> {
	const bytes = await readCapped(request, MAX_MCP_BODY_BYTES);
	if (!bytes) return errorResponse(413, "too_large", "request body is too large", id);
	let body: { url?: unknown; headers?: unknown };
	try {
		body = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return errorResponse(400, "bad_request", "invalid JSON body", id);
	}
	if (typeof body !== "object" || body === null || typeof body.url !== "string" || !body.url) {
		return errorResponse(400, "bad_request", "url must be a non-empty string", id);
	}
	let url: URL;
	try {
		url = new URL(body.url);
	} catch {
		return errorResponse(400, "bad_request", "url must be a valid URL", id);
	}
	// Only Streamable HTTP is supported; stdio (and anything else) is rejected plainly, per the ticket.
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return errorResponse(400, "bad_request", `unsupported scheme "${url.protocol}" - only Streamable HTTP (http/https) MCP servers are supported, not stdio`, id);
	}
	if (!isPublicHost(url.hostname)) {
		return errorResponse(400, "bad_request", "url must point at a public host, not localhost, a private or link-local address, or an internal name", id);
	}
	let headers: Record<string, string> = {};
	if (body.headers !== undefined) {
		if (typeof body.headers !== "object" || body.headers === null || Array.isArray(body.headers)) {
			return errorResponse(400, "bad_request", "headers must be an object of name to value", id);
		}
		headers = body.headers as Record<string, string>;
		const names = Object.keys(headers);
		if (names.length > MAX_HEADERS) return errorResponse(400, "bad_request", `at most ${MAX_HEADERS} headers`, id);
		for (const value of Object.values(headers)) {
			if (typeof value !== "string" || !value) return errorResponse(400, "bad_request", "every header value must be a non-empty string", id);
		}
		// A header is usually a token: over plain http it would travel in clear text on every request.
		if (names.length > 0 && url.protocol !== "https:") return errorResponse(400, "bad_request", "headers are only sent to an https url", id);
	}

	const ws = workspace(env);
	const previous = await ws.getMcpServer(name);
	const headerSecrets: Record<string, string> = {};
	for (const [header, value] of Object.entries(headers)) {
		const secretName = mcpHeaderSecretName(name, header);
		await ws.setSecret(secretName, value, { proxyOnly: true, agentReadable: false, source: "api" });
		headerSecrets[header] = secretName;
	}
	// A header dropped from this PUT no longer has a row: remove its now-orphaned secret.
	if (previous) {
		for (const [staleHeader, staleSecret] of Object.entries(previous.headers)) {
			if (!(staleHeader in headerSecrets)) await ws.deleteSecret(staleSecret);
		}
	}
	await ws.setMcpServer(name, url.toString(), headerSecrets);
	return Response.json({ ok: true }, { status: 201 });
}
