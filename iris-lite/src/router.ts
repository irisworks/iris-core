import { DEFAULT_MAX_UPLOAD_BYTES } from "@irisworks/iris-runtime/api-helpers";
import { parseEvent } from "@irisworks/iris-runtime/event-format";
import { authorize } from "./auth";
import { readCapped } from "./body";
import { CONFIG_MODEL_PATH, configModel } from "./config-routes";
import {
	getHistory,
	getOperation,
	HISTORY_PATH,
	injectTurn,
	INJECT_TURN_PATH,
	MESSAGE_PATH,
	OPERATION_PATH,
	postMessage,
	RESET_PATH,
	resetSession,
	STOP_PATH,
	stopSession,
	STREAM_PATH,
	streamSession,
} from "./conversation-routes";
import type { Env } from "./env";
import { errorResponse, requestId, withRequestId } from "./errors";
import { SECRET_ITEM_PATH, secretItem, SECRETS_PATH, secretsCollection } from "./secrets-routes";
import { setupPage } from "./setup-page";
import { setupStatus, telegramClaim } from "./setup-routes";
import { telegramWebhook } from "./telegram";
import { sessionItem, SESSION_ID_PATH, sessionsCollection, SESSIONS_PATH } from "./sessions-routes";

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
			return setupPage();
		case "/health":
			return Response.json({ ok: true, configured: Boolean(env.IRIS_API_TOKEN) });
		default:
			return errorResponse(404, "not_found", "not found", id);
	}
}

const ATTACHMENTS_PATH = /^\/sessions\/([\w-]{1,64})\/attachments$/;

// Raw body plus an X-Filename header. The registry touch is added with the sessions routes (M1.8).
async function uploadAttachment(request: Request, env: Env, id: string, sessionId: string): Promise<Response> {
	if (request.method !== "POST") return errorResponse(405, "method_not_allowed", "use POST", id);
	const sent = request.headers.get("X-Filename");
	if (!sent) return errorResponse(400, "bad_request", "X-Filename header is required", id);
	const bytes = await readCapped(request, DEFAULT_MAX_UPLOAD_BYTES);
	if (!bytes) return errorResponse(413, "too_large", "file is over the upload limit", id);
	const name = decodeName(sent);
	const result = await env.IRIS_CHANNEL.getByName(sessionId).saveAttachment(name, bytes);
	if ("error" in result) return errorResponse(413, "too_large", result.error, id);
	return Response.json({ path: result.path }, { status: 201 });
}

// Header values are plain ASCII, so a client percent-encodes the name (`r%C3%A9sum%C3%A9.pdf`); a name that is not valid encoding is used as sent.
function decodeName(sent: string): string {
	try {
		return decodeURIComponent(sent);
	} catch {
		return sent;
	}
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
