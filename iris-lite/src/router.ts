import { DEFAULT_MAX_UPLOAD_BYTES } from "@irisworks/iris-runtime/api-helpers";
import { parseEvent } from "@irisworks/iris-runtime/event-format";
import { authorize } from "./http/auth";
import { readCapped } from "./http/body";
import { CONFIG_MODEL_PATH, configModel } from "./http/config-routes";
import {
	getHistory,
	getOperation,
	HISTORY_PATH,
	injectTurn,
	INJECT_TURN_PATH,
	MESSAGE_PATH,
	OPERATION_PATH,
	postMessage,
	requireSession,
	RESET_PATH,
	resetSession,
	STOP_PATH,
	stopSession,
	STREAM_PATH,
	streamSession,
} from "./http/conversation-routes";
import type { Env } from "./env";
import { errorResponse, requestId, withRequestId } from "./http/errors";
import { MCP_SERVER_ITEM_PATH, mcpServerItem, MCP_SERVERS_PATH, mcpServersCollection } from "./mcp/mcp-routes";
import { SECRET_ITEM_PATH, secretItem, SECRETS_PATH, secretsCollection } from "./secrets/secrets-routes";
import { setupPage } from "./http/setup-page";
import { setupStatus, telegramClaim } from "./http/setup-routes";
import { telegramWebhook } from "./transports/telegram/telegram";
import { sessionItem, SESSION_ID_PATH, sessionsCollection, SESSIONS_PATH } from "./sessions/sessions-routes";

// Kept separate from index.ts so it can be tested in plain Node/vitest,
// without pulling in the Durable Object classes (and "cloudflare:workers",
// which only exists in the real Workers runtime).
export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		// One id per request, made here and echoed on every response, success or error.
		const id = requestId(request);
		try {
			return withRequestId(await route(request, env, id), id);
		} catch (error) {
			// The caller gets a generic message and the id; the detail goes to the Worker's logs.
			console.error(`[${id}] unhandled error`, error);
			return errorResponse(500, "internal_error", "internal error", id);
		}
	},
};

async function route(request: Request, env: Env, id: string): Promise<Response> {
	const unauthorized = authorize(request, env, id);
	if (unauthorized) return unauthorized;

	const { pathname } = new URL(request.url);
	if (pathname === "/sessions/watch") {
		if (request.method !== "GET") return errorResponse(405, "method_not_allowed", "use GET", id);
		return env.IRIS_WORKSPACE.getByName("workspace").fetch(new Request("https://workspace/watch"));
	}
	if (pathname === "/sessions/upload") return uploadWorkspaceAttachment(request, env, id);
	const sessionAction = SESSION_ACTION_PATH.exec(pathname);
	if (sessionAction) return controlPlaneSessionAction(request, env, id, sessionAction[1], sessionAction[2] === "warm" ? "warm" : "abort");
	const attachments = ATTACHMENTS_PATH.exec(pathname);
	if (attachments) return uploadAttachment(request, env, id, attachments[1]);
	const operation = OPERATION_PATH.exec(pathname);
	if (operation) return getOperation(request, env, id, operation[1], operation[2]);
	const stream = STREAM_PATH.exec(pathname);
	if (stream) return streamSession(request, env, id, stream[1]);
	const history = HISTORY_PATH.exec(pathname);
	if (history) return getHistory(request, env, id, history[1]);
	const stop = STOP_PATH.exec(pathname);
	if (stop) return stopSession(request, env, id, stop[1]);
	const reset = RESET_PATH.exec(pathname);
	if (reset) return resetSession(request, env, id, reset[1]);
	const inject = INJECT_TURN_PATH.exec(pathname);
	if (inject) return injectTurn(request, env, id, inject[1]);
	const message = MESSAGE_PATH.exec(pathname);
	if (message) return postMessage(request, env, id, message[1]);
	if (pathname === SESSIONS_PATH) return sessionsCollection(request, env, id);
	const sessionId = SESSION_ID_PATH.exec(pathname);
	if (sessionId) return sessionItem(request, env, id, sessionId[1]);
	if (pathname === CONFIG_MODEL_PATH) return configModel(request, env, id);
	if (pathname === SECRETS_PATH) return secretsCollection(request, env, id);
	const secretName = SECRET_ITEM_PATH.exec(pathname);
	if (secretName) return secretItem(request, env, id, decodeName(secretName[1]));
	if (pathname === MCP_SERVERS_PATH) return mcpServersCollection(request, env, id);
	const mcpServerName = MCP_SERVER_ITEM_PATH.exec(pathname);
	if (mcpServerName) return mcpServerItem(request, env, id, decodeName(mcpServerName[1]));
	switch (pathname) {
		case "/event":
			return addEvent(request, env, id);
		case "/telegram/webhook":
			return telegramWebhook(request, env, id);
		case "/telegram/claim":
			return telegramClaim(request, env, id);
		case "/setup/status":
			return setupStatus(request, env, id);
		case "/setup":
			if (request.method !== "GET" && request.method !== "HEAD") return errorResponse(405, "method_not_allowed", "use GET", id);
			return setupPage();
		case "/health":
			if (request.method !== "GET" && request.method !== "HEAD") return errorResponse(405, "method_not_allowed", "use GET", id);
			return Response.json({ ok: true, configured: Boolean(env.IRIS_API_TOKEN) });
		default:
			return errorResponse(404, "not_found", "not found", id);
	}
}

const ATTACHMENTS_PATH = /^\/sessions\/([\w-]{1,128})\/attachments$/;
const SESSION_ACTION_PATH = /^\/sessions\/([\w-]{1,128})\/(warm|abort)$/;

// Raw body plus an X-Filename header.
async function uploadAttachment(request: Request, env: Env, id: string, sessionId: string): Promise<Response> {
	if (request.method !== "POST") return errorResponse(405, "method_not_allowed", "use POST", id);
	const missing = await requireSession(env, id, sessionId);
	if (missing) return missing;
	const sent = request.headers.get("X-Filename");
	if (!sent) return errorResponse(400, "bad_request", "X-Filename header is required", id);
	const bytes = await readCapped(request, DEFAULT_MAX_UPLOAD_BYTES);
	if (!bytes) return errorResponse(413, "too_large", "file is over the upload limit", id);
	const name = decodeName(sent);
	const result = await env.IRIS_CHANNEL.getByName(sessionId).saveAttachment(name, bytes);
	if ("error" in result) return errorResponse(413, "too_large", result.error, id);
	return Response.json({ path: result.path }, { status: 201 });
}

// The JSON body holds the file as base64 (4/3 the size) and is parsed in memory next to its decoded copy, so this
// is kept well under the Worker's memory limit. A larger file uses the raw `POST /sessions/:id/attachments` route.
const MAX_BASE64_UPLOAD_BODY_BYTES = 16 * 1024 * 1024;

async function uploadWorkspaceAttachment(request: Request, env: Env, id: string): Promise<Response> {
	if (request.method !== "POST") return errorResponse(405, "method_not_allowed", "use POST", id);
	const bytes = await readCapped(request, MAX_BASE64_UPLOAD_BODY_BYTES);
	if (!bytes) return errorResponse(413, "too_large", "upload body is too large", id);

	let body: { filename?: unknown; contentBase64?: unknown; agentName?: unknown; sessionId?: unknown };
	try {
		body = JSON.parse(new TextDecoder().decode(bytes)) as typeof body;
	} catch {
		return errorResponse(400, "bad_request", "invalid JSON body", id);
	}
	if (typeof body.filename !== "string" || !body.filename || typeof body.contentBase64 !== "string" || !body.contentBase64) {
		return errorResponse(400, "bad_request", "filename and contentBase64 are required", id);
	}
	if (body.agentName !== undefined && (typeof body.agentName !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(body.agentName))) {
		return errorResponse(400, "bad_request", "invalid agentName", id);
	}
	if (body.agentName !== undefined && body.agentName !== "main") {
		return errorResponse(400, "bad_request", "sub-agent uploads are not supported", id);
	}

	if (body.sessionId !== undefined && (typeof body.sessionId !== "string" || !/^[\w-]{1,128}$/.test(body.sessionId))) {
		return errorResponse(400, "bad_request", "invalid sessionId", id);
	}
	// Only a conversation's own workspace is read by its agent; without a sessionId the file goes to a shared one.
	if (body.sessionId !== undefined) {
		const missing = await requireSession(env, id, body.sessionId);
		if (missing) return missing;
	}

	let file: Uint8Array;
	try {
		file = decodeBase64(body.contentBase64);
	} catch {
		return errorResponse(400, "bad_request", "contentBase64 must be valid base64", id);
	}
	const result = await env.IRIS_CHANNEL.getByName(body.sessionId ?? "control-plane-uploads").saveAttachment(body.filename, file);
	if ("error" in result) return errorResponse(413, "too_large", result.error, id);
	return Response.json({ local: result.path.replace(/^\/workspace\//, ""), original: body.filename });
}

async function controlPlaneSessionAction(
	request: Request,
	env: Env,
	id: string,
	sessionId: string,
	action: "warm" | "abort",
): Promise<Response> {
	if (request.method !== "POST") return errorResponse(405, "method_not_allowed", "use POST", id);
	const missing = await requireSession(env, id, sessionId);
	if (missing) return missing;
	const channel = env.IRIS_CHANNEL.getByName(sessionId);
	if (action === "warm") await channel.warm();
	else await channel.abort();
	return Response.json({ ok: true });
}

// Header values are plain ASCII, so a client percent-encodes the name (`r%C3%A9sum%C3%A9.pdf`); a name that is not valid encoding is used as sent.
function decodeName(sent: string): string {
	try {
		return decodeURIComponent(sent);
	} catch {
		return sent;
	}
}

function decodeBase64(value: string): Uint8Array {
	// atob rejects characters outside the alphabet; a regex over a multi-MB string is slow and can fail on its own.
	if (value.length % 4 !== 0) throw new Error("invalid base64");
	const binary = atob(value);
	return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

const MAX_EVENT_BODY_BYTES = 16_000;

// The body is core's event file as JSON: { type, channelId, text, at | schedule + timezone }.
async function addEvent(request: Request, env: Env, id: string): Promise<Response> {
	if (request.method !== "POST") return errorResponse(405, "method_not_allowed", "use POST", id);
	const bytes = await readCapped(request, MAX_EVENT_BODY_BYTES);
	if (!bytes) return errorResponse(413, "too_large", "event body is too large", id);
	const body = new TextDecoder().decode(bytes);
	let event;
	try {
		event = parseEvent(body, "request body");
	} catch (error) {
		return errorResponse(400, "bad_request", error instanceof Error ? error.message : "invalid event", id);
	}
	if (!event) return errorResponse(400, "bad_request", "invalid event", id);
	const result = await env.IRIS_WORKSPACE.getByName("workspace").createSchedule(event);
	if ("error" in result) return errorResponse(400, "bad_request", result.error, id);
	return Response.json({ id: result.id }, { status: 201 });
}
