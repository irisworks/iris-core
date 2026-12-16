// A minimal Worker around run_code's real backend: a Durable Object with a Workspace and the codemode backend on
// a real Worker Loader, so a test can run scripts the way the agent's tool does.
import { Workspace } from "@cloudflare/computer";
import { DurableObject } from "cloudflare:workers";
import { runCode, runCodeBackend } from "../../src/tools/run-code";

interface Env {
	LOADER: WorkerLoader;
	BOX: DurableObjectNamespace<CodeBox>;
	// Present only to prove the script cannot see it.
	IRIS_ENCRYPTION_KEY: string;
}

export class CodeBox extends DurableObject<Env> {
	readonly #workspace = new Workspace({ storage: this.ctx.storage, backends: [runCodeBackend(this.env.LOADER)] });

	run(args: { code: string; input?: unknown; timeoutSeconds?: number }) {
		return runCode(this.#workspace, args);
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const args = (await request.json()) as Parameters<CodeBox["run"]>[0];
		return Response.json(await env.BOX.getByName("box").run(args));
	},
};
