// Placeholder classes so wrangler's Durable Object bindings resolve.
// M1.4 fills these in with the real IrisChannel/IrisWorkspace behaviour.
export class IrisChannel {}
export class IrisWorkspace {}

interface Env {
	IRIS_CHANNEL: DurableObjectNamespace;
	IRIS_WORKSPACE: DurableObjectNamespace;
	AI: Ai;
}

export default {
	async fetch(_request: Request, _env: Env): Promise<Response> {
		return new Response("iris-lite: not yet implemented", { status: 501 });
	},
};
