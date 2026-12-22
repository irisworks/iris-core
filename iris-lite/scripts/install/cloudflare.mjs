const API = "https://api.cloudflare.com/client/v4";

export const DEFAULT_GATEWAY_ID = "iris-lite";

async function cloudflareFetch(path, apiToken, options, fetchImpl) {
	const response = await fetchImpl(`${API}${path}`, {
		...options,
		headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json", ...options?.headers },
	});
	const body = await response.json();
	if (!body.success) {
		const message = body.errors?.map((error) => error.message).join("; ") || response.statusText;
		throw new Error(`Cloudflare API error (${response.status}): ${message}`);
	}
	return body.result;
}

/** Every AI Gateway on the account - used to check whether one by this id already exists, since a repeated create returns 400. */
export async function listGateways(accountId, apiToken, fetchImpl = fetch) {
	return cloudflareFetch(`/accounts/${accountId}/ai-gateway/gateways`, apiToken, {}, fetchImpl);
}

/** Whether a Worker script by this name is already deployed on the account. */
export async function workerExists(accountId, apiToken, workerName, fetchImpl = fetch) {
	const scripts = await cloudflareFetch(`/accounts/${accountId}/workers/scripts`, apiToken, {}, fetchImpl);
	return scripts.some((script) => script.id === workerName);
}

/**
 * Six fields the API actually requires on create (confirmed against Cloudflare's own
 * API reference, not the ticket's "all five fields" - see the plan doc). Values picked
 * to match what a fresh gateway looks like with nothing turned on: no cache, no rate
 * limiting, logs collected.
 */
function createPayload(gatewayId) {
	return {
		id: gatewayId,
		cache_ttl: 0,
		cache_invalidate_on_update: false,
		collect_logs: true,
		rate_limiting_interval: 0,
		rate_limiting_limit: 0,
	};
}

/** Creates the AI Gateway. Only call this once `listGateways` has confirmed one by this id does not already exist. */
export async function createGateway(accountId, apiToken, gatewayId = DEFAULT_GATEWAY_ID, fetchImpl = fetch) {
	return cloudflareFetch(
		`/accounts/${accountId}/ai-gateway/gateways`,
		apiToken,
		{ method: "POST", body: JSON.stringify(createPayload(gatewayId)) },
		fetchImpl,
	);
}

/** GETs first, creates only if none by this id exists yet - safe to call on every run. */
export async function ensureGateway(accountId, apiToken, gatewayId = DEFAULT_GATEWAY_ID, fetchImpl = fetch) {
	const existing = (await listGateways(accountId, apiToken, fetchImpl)).find((gateway) => gateway.id === gatewayId);
	if (existing) return { gateway: existing, created: false };
	return { gateway: await createGateway(accountId, apiToken, gatewayId, fetchImpl), created: true };
}
