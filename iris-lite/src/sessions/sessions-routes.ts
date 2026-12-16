import type { Env } from "../env";
import { errorResponse } from "../http/errors";
import type { SessionWire } from "../agent/iris-workspace";

export const SESSIONS_PATH = "/sessions";
export const SESSION_ID_PATH = /^\/sessions\/([\w-]{1,128})$/;

export async function sessionsCollection(request: Request, env: Env, id: string): Promise<Response> {
	if (request.method === "POST") return createSession(request, env, id);
	if (request.method === "GET") return listSessions(request, env, id);
	return errorResponse(405, "method_not_allowed", "use GET or POST", id);
}

export async function sessionItem(request: Request, env: Env, id: string, sessionId: string): Promise<Response> {
	if (request.method === "GET") return getSession(env, id, sessionId);
	if (request.method === "PATCH") return patchSession(request, env, id, sessionId);
	if (request.method === "DELETE") return deleteSession(env, id, sessionId);
	return errorResponse(405, "method_not_allowed", "use GET, PATCH or DELETE", id);
}

async function createSession(request: Request, env: Env, id: string): Promise<Response> {
	let body: { userId?: string; title?: string; metadata?: Record<string, unknown> };
	try {
		body = (await readJsonBody(request)) as typeof body;
	} catch {
		return errorResponse(400, "bad_request", "invalid JSON body", id);
	}
	const sessionId = crypto.randomUUID();
	try {
		await env.IRIS_WORKSPACE.getByName("workspace").createSession({
			id: sessionId,
			transport: "api",
			userId: body.userId,
			title: body.title,
			metadata: body.metadata !== undefined ? JSON.stringify(body.metadata) : undefined,
		});
	} catch (error) {
		return errorResponse(400, "bad_request", error instanceof Error ? error.message : String(error), id);
	}
	return Response.json({ id: sessionId }, { status: 201 });
}

async function listSessions(request: Request, env: Env, id: string): Promise<Response> {
	const url = new URL(request.url);
	const limitParam = url.searchParams.get("limit");
	const limit = limitParam === null ? undefined : Number(limitParam);
	if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
		return errorResponse(400, "bad_request", "limit must be a positive integer", id);
	}
	const cursor = url.searchParams.get("cursor") ?? undefined;
	try {
		const page = await env.IRIS_WORKSPACE.getByName("workspace").listSessions({ limit, cursor });
		return Response.json({ sessions: page.sessions.map(toSessionJson), nextCursor: page.nextCursor });
	} catch {
		return errorResponse(400, "bad_request", "invalid cursor", id);
	}
}

async function getSession(env: Env, id: string, sessionId: string): Promise<Response> {
	const row = await env.IRIS_WORKSPACE.getByName("workspace").getSession(sessionId);
	if (!row) return errorResponse(404, "not_found", "session not found", id);
	return Response.json(toSessionJson(row));
}

async function patchSession(request: Request, env: Env, id: string, sessionId: string): Promise<Response> {
	let body: { title?: string; metadata?: Record<string, unknown> };
	try {
		body = (await readJsonBody(request)) as typeof body;
	} catch {
		return errorResponse(400, "bad_request", "invalid JSON body", id);
	}
	const row = await env.IRIS_WORKSPACE.getByName("workspace").patchSession(sessionId, {
		title: body.title,
		metadata: body.metadata !== undefined ? JSON.stringify(body.metadata) : undefined,
	});
	if (!row) return errorResponse(404, "not_found", "session not found", id);
	return Response.json(toSessionJson(row));
}

// Wipes the conversation's whole object (transcript, chat memory, files), cancels its schedules
// (a no-op until M2.10) and removes the registry row. Retrying on an already-deleting row (a crash
// left it mid-way) repeats the same sequence - safe, since wiping an empty object is a no-op.
async function deleteSession(env: Env, id: string, sessionId: string): Promise<Response> {
	const existed = await env.IRIS_WORKSPACE.getByName("workspace").deleteSession(sessionId);
	if (!existed) return errorResponse(404, "not_found", "session not found", id);
	return Response.json({ ok: true });
}

export async function readJsonBody(request: Request): Promise<unknown> {
	const text = await request.text();
	return text ? JSON.parse(text) : {};
}

// Timestamps as ISO strings for the wire, matching core's Session convention. external_key is Lite's own
// bookkeeping (how a channel's row is found again), not something an API client needs to see.
function toSessionJson(row: SessionWire) {
	return {
		id: row.id,
		transport: row.transport,
		title: row.title,
		userId: row.userId,
		createdAt: new Date(row.createdAt).toISOString(),
		lastActiveAt: new Date(row.lastActiveAt).toISOString(),
		status: row.status,
		integrations: JSON.parse(row.integrations),
		metadata: JSON.parse(row.metadata),
	};
}
