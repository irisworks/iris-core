import { DEFAULT_MAX_UPLOAD_BYTES } from "@irisworks/iris-runtime/api-helpers";
import { parseEvent } from "@irisworks/iris-runtime/event-format";
import { authorize } from "./auth";
import type { Env } from "./env";
import { errorResponse, requestId, withRequestId } from "./errors";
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
	if (pathname === SESSIONS_PATH) return sessionsCollection(request, env, id);
	const sessionId = SESSION_ID_PATH.exec(pathname);
	if (sessionId) return sessionItem(request, env, id, sessionId[1]);
	switch (pathname) {
		case "/event":
			return addEvent(request, env, id);
		case "/health":
			return Response.json({ ok: true, configured: Boolean(env.IRIS_API_TOKEN) });
		// Routes get added by later tickets (M1.8 sessions, M2.5 Telegram, ...).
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

/** The body, or `null` once it passes `cap` bytes. Counts as it reads, so a chunked body with no Content-Length is stopped early too. */
async function readCapped(request: Request, cap: number): Promise<Uint8Array | null> {
	if (!request.body) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = request.body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > cap) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) (bytes.set(chunk, offset), (offset += chunk.length));
	return bytes;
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
