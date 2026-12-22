// The control-plane gateway's view of the sessions API, as data plus a small runner.
// Run against core (iris-runtime/test/contract.test.mjs). Core is the reference: the steps are what core answers
// today. Lite has its own copy (iris-lite/test/workerd/shared-contract.mjs): copy API changes there by hand.
//
// A step lists only the status and the response fields the gateway reads, not whole bodies.
// `gaps` is the allow-list of differences that are known: `{ core?: gap, lite?: gap }`, a gap being
// `{ is, why }`. On a side with a gap the step is EXPECTED to fail with a problem starting with `is`
// (for example "status 404,"). Any other failure is a new difference and fails the run, and so does a
// gap that closed (remove its entry), so the list cannot go stale.

const TYPES = {
	string: (v) => typeof v === "string",
	array: (v) => Array.isArray(v),
};

// `capture` reads the first of these fields off the create response, so the gap there does not hide the later steps.
const SESSION_ID_FIELDS = ["sessionId", "id"];

export const steps = [
	{ name: "health is open", method: "GET", path: "/health", auth: false, status: 200, fields: { ok: true } },
	{
		name: "no token is refused",
		method: "GET",
		path: "/sessions",
		auth: false,
		status: 401,
		fields: { error: "string" },
		gaps: { lite: { is: "field \"error\"", why: "Lite's error is { error: { code, message }, requestId }, core's is { error: string }" } },
	},
	{
		name: "create",
		method: "POST",
		path: "/sessions",
		// originChannel/originThreadTs are core's required fields; Lite ignores them and reads title.
		body: { originChannel: "C1", originThreadTs: "1.0", title: "contract", metadata: { k: "v" } },
		status: 201,
		fields: { sessionId: "string" },
		capture: "id",
		gaps: { lite: { is: "field \"sessionId\"", why: "Lite returns { id }, core returns { sessionId, ... }" } },
	},
	{ name: "create, invalid JSON", method: "POST", path: "/sessions", raw: "{", status: 400 },
	{ name: "list", method: "GET", path: "/sessions", status: 200, fields: { sessions: "array" } },
	{
		name: "get",
		method: "GET",
		path: "/sessions/:id",
		status: 200,
		fields: { sessionId: "string" },
		gaps: { lite: { is: "field \"sessionId\"", why: "Lite returns { id }, core returns { sessionId, ... }" } },
	},
	{ name: "get, unknown id", method: "GET", path: "/sessions/nope", status: 404 },
	{ name: "patch", method: "PATCH", path: "/sessions/:id", body: { metadata: { k: "v2" } }, status: 200 },
	{ name: "patch, unknown id", method: "PATCH", path: "/sessions/nope", body: { metadata: {} }, status: 404 },
	{
		name: "message, sync",
		method: "POST",
		path: "/sessions/:id/message",
		body: { text: "hi" },
		status: 200,
		fields: { text: "string" },
	},
	{
		name: "message, async (wait: false)",
		method: "POST",
		path: "/sessions/:id/message",
		body: { text: "hi", wait: false },
		status: 202,
		gaps: { core: { is: "status 200,", why: "core has no async mode, it always waits" } },
	},
	{ name: "message, no text", method: "POST", path: "/sessions/:id/message", body: {}, status: 400 },
	{
		name: "stream",
		method: "GET",
		path: "/sessions/:id/stream",
		status: 200,
		sse: true,
	},
	{
		name: "history",
		method: "GET",
		path: "/sessions/:id/history",
		status: 200,
		fields: { history: "array" },
	},
	{ name: "stop", method: "POST", path: "/sessions/:id/stop", status: 200, fields: { status: "ok" } },
	{
		name: "abort",
		method: "POST",
		path: "/sessions/:id/abort",
		status: 200,
		gaps: { core: { is: "status 404,", why: "gateway-only route, core lacks it" } },
	},
	{ name: "reset", method: "POST", path: "/sessions/:id/reset", status: 200, fields: { status: "ok" } },
	{
		name: "warm",
		method: "POST",
		path: "/sessions/:id/warm",
		status: 200,
		gaps: { core: { is: "status 404,", why: "gateway-only route, core lacks it" } },
	},
	{
		name: "watch",
		method: "GET",
		path: "/sessions/watch",
		status: 200,
		sse: true,
		gaps: { core: { is: "status 404,", why: "gateway-only route, core lacks it" } },
	},
	{
		name: "attachments",
		method: "POST",
		path: "/sessions/:id/attachments",
		headers: { "X-Filename": "a.txt" },
		raw: "hello",
		status: 200,
		fields: { local: "string" },
		gaps: { lite: { is: "status 201,", why: "Lite answers 201 { path }, core answers 200 { local }" } },
	},
	{ name: "attachments, no X-Filename", method: "POST", path: "/sessions/:id/attachments", raw: "hello", status: 400 },
	{
		name: "upload",
		method: "POST",
		path: "/sessions/upload",
		body: { filename: "a.txt", contentBase64: "aGVsbG8=" },
		status: 200,
		fields: { local: "string" },
		gaps: { core: { is: "status 404,", why: "gateway-only route, core lacks it" } },
	},
	{
		name: "delete",
		method: "DELETE",
		path: "/sessions/:id",
		status: 200,
		fields: { ok: true },
		gaps: { core: { is: "status 404,", why: "gateway-only route, core lacks it" } },
	},
	{ name: "get after delete", method: "GET", path: "/sessions/:id", status: 404, gaps: { core: { is: "status 200,", why: "core cannot delete, so the session is still there" } } },
];

function check(step, res, body, contentType) {
	if (res.status !== step.status) return `status ${res.status}, want ${step.status}`;
	if (step.sse && !contentType.startsWith("text/event-stream")) return `content-type ${contentType}, want text/event-stream`;
	for (const [field, want] of Object.entries(step.fields ?? {})) {
		const got = body?.[field];
		if (want in TYPES ? !TYPES[want](got) : got !== want) return `field "${field}" is ${JSON.stringify(got)}, want ${want}`;
	}
	return null;
}

/**
 * Runs every step against `base`. `side` is "core" or "lite" and picks the allow-list.
 * `fetchImpl` defaults to fetch; Miniflare passes its own `dispatchFetch`.
 * Returns the list of failures, empty when the side matches the contract and its allow-list.
 */
export async function runContract({ base, token, side, fetchImpl = fetch }) {
	const failures = [];
	let id;
	for (const step of steps) {
		// Without a session id from create, every later :id step would only repeat that one failure.
		if (step.path.includes(":id") && !id) continue;
		const headers = { ...step.headers };
		if (step.auth !== false) headers.Authorization = `Bearer ${token}`;
		const raw = step.raw ?? (step.body ? JSON.stringify(step.body) : undefined);
		if (step.body) headers["Content-Type"] = "application/json";
		const abort = new AbortController();
		let problem;
		try {
			const res = await fetchImpl(base + step.path.replace(":id", id), {
				method: step.method,
				headers,
				body: raw,
				signal: abort.signal,
			});
			const contentType = res.headers.get("content-type") ?? "";
			// A stream never ends: its status and headers are the whole check.
			const body = step.sse ? undefined : await res.json().catch(() => undefined);
			abort.abort();
			problem = check(step, res, body, contentType);
			if (step.capture) {
				id = SESSION_ID_FIELDS.map((f) => body?.[f]).find(Boolean);
				if (!id) failures.push(`${step.name}: no session id in the response (${SESSION_ID_FIELDS.join(" or ")}), so the steps that need one are skipped`);
			}
		} catch (error) {
			problem = `request failed: ${error}`;
		}
		const gap = step.gaps?.[side];
		if (!gap && problem) failures.push(`${step.name}: ${problem}`);
		else if (gap && !problem) failures.push(`${step.name}: matches the contract now, remove its ${side} gap ("${gap.why}")`);
		else if (gap && !problem.startsWith(gap.is)) failures.push(`${step.name}: fails differently from its ${side} gap ("${gap.why}"): ${problem}`);
	}
	return failures;
}
