import type { Env } from "./env";
import { errorResponse } from "./errors";
import { readJsonBody } from "./sessions-routes";
import { liveModels, MODEL_API_KEY_SECRET, MODEL_PROVIDER_SETTING, MODEL_SETTING } from "./live-models";

export const CONFIG_MODEL_PATH = "/config/model";

const REAL_PROVIDERS = new Set(["anthropic", "openai", "workers-ai", "amazon-bedrock"]);

export async function configModel(request: Request, env: Env, id: string): Promise<Response> {
	if (request.method !== "PUT") return errorResponse(405, "method_not_allowed", "use PUT", id);

	let body: { provider?: string; apiKey?: string; model?: string };
	try {
		body = (await readJsonBody(request)) as typeof body;
	} catch {
		return errorResponse(400, "bad_request", "invalid JSON body", id);
	}
	if (body.provider !== undefined && !REAL_PROVIDERS.has(body.provider)) {
		return errorResponse(400, "bad_request", `provider must be one of ${[...REAL_PROVIDERS].join(", ")}`, id);
	}

	const workspace = env.IRIS_WORKSPACE.getByName("workspace");
	// Switching provider drops the previous provider's stored model id and key unless this request replaces them.
	if (body.provider !== undefined && body.provider !== (await workspace.getSetting(MODEL_PROVIDER_SETTING))) {
		if (body.model === undefined) await workspace.deleteSetting(MODEL_SETTING);
		if (body.apiKey === undefined) await workspace.deleteSecret(MODEL_API_KEY_SECRET);
	}
	if (body.provider !== undefined) await workspace.setSetting(MODEL_PROVIDER_SETTING, body.provider);
	if (body.model !== undefined) await workspace.setSetting(MODEL_SETTING, body.model);
	// A key never lands in the plain settings table - only the encrypted secret.
	if (body.apiKey !== undefined) await workspace.setSecret(MODEL_API_KEY_SECRET, body.apiKey, { source: "api" });

	const [provider, model, apiKey] = await Promise.all([
		workspace.getSetting(MODEL_PROVIDER_SETTING) as Promise<string | undefined>,
		workspace.getSetting(MODEL_SETTING) as Promise<string | undefined>,
		workspace.getSecret(MODEL_API_KEY_SECRET),
	]);
	const { source } = liveModels(env, { provider, model, apiKey });
	return Response.json({ provider: provider ?? env.IRIS_MODEL_PROVIDER ?? "anthropic", model, source });
}
