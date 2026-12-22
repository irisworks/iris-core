import { readCapped } from "../http/body";
import type { Env } from "../env";
import { errorResponse } from "../http/errors";
import { SECRET_NAME_RE } from "./secret-crypto";

export const SECRETS_PATH = "/secrets";
export const SECRET_ITEM_PATH = /^\/secrets\/([^/]+)$/;

const MAX_SECRET_BODY_BYTES = 64_000;

const workspace = (env: Env) => env.IRIS_WORKSPACE.getByName("workspace");

export async function secretsCollection(request: Request, env: Env, id: string): Promise<Response> {
	if (request.method !== "GET") return errorResponse(405, "method_not_allowed", "use GET", id);
	return Response.json({ secrets: await workspace(env).listSecrets() }); // metadata only
}

export async function secretItem(request: Request, env: Env, id: string, name: string): Promise<Response> {
	if (!SECRET_NAME_RE.test(name)) return errorResponse(400, "bad_request", "invalid secret name", id);
	if (request.method === "GET") return getSecret(env, id, name);
	if (request.method === "PUT") return putSecret(request, env, id, name);
	if (request.method === "DELETE") {
		return (await workspace(env).deleteSecret(name)) ? Response.json({ ok: true }) : errorResponse(404, "not_found", "secret not found", id);
	}
	return errorResponse(405, "method_not_allowed", "use GET, PUT or DELETE", id);
}

// Metadata, plus the value when the row is agentReadable and not proxyOnly. Every request here is the API (bearer), never the model.
async function getSecret(env: Env, id: string, name: string): Promise<Response> {
	const row = (await workspace(env).listSecrets()).find((s) => s.name === name);
	if (!row) return errorResponse(404, "not_found", "secret not found", id);
	const readable = row.agentReadable && !row.proxyOnly;
	return Response.json({ ...row, ...(readable ? { value: await workspace(env).getSecret(name) } : {}) });
}

async function putSecret(request: Request, env: Env, id: string, name: string): Promise<Response> {
	const bytes = await readCapped(request, MAX_SECRET_BODY_BYTES);
	if (!bytes) return errorResponse(413, "too_large", "secret body is too large", id);
	let body: null | { value?: unknown; proxyOnly?: unknown; agentReadable?: unknown };
	try {
		body = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return errorResponse(400, "bad_request", "invalid JSON body", id);
	}
	if (typeof body !== "object" || body === null || typeof body.value !== "string" || !body.value) return errorResponse(400, "bad_request", "value must be a non-empty string", id);
	for (const flag of [body.proxyOnly, body.agentReadable]) {
		if (flag !== undefined && typeof flag !== "boolean") return errorResponse(400, "bad_request", "proxyOnly and agentReadable must be booleans", id);
	}
	const proxyOnly = body.proxyOnly === true;
	// A proxyOnly value is never shown to the model, so it is never agentReadable either. Hidden by
	// default otherwise too: the owner's own GET returns a value only when agentReadable is set
	// explicitly to true - a bare PUT with no flags is not an invitation to read the value back.
	await workspace(env).setSecret(name, body.value, { proxyOnly, agentReadable: !proxyOnly && body.agentReadable === true, source: "api" });
	return Response.json({ ok: true }, { status: 201 });
}
