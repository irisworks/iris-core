// Bundled by esbuild in run.mjs and loaded into Miniflare. Exercises the real
// IrisWorkspace class - real Durable Object SQLite storage, real WebCrypto -
// not the node:sqlite simulation the rest of SecretStore's tests use.
import { IrisWorkspace } from "../../src/iris-workspace";

export { IrisWorkspace };

interface Env {
	WORKSPACE: DurableObjectNamespace<IrisWorkspace>;
}

export default {
	async fetch(_request: Request, env: Env): Promise<Response> {
		const workspace = env.WORKSPACE.getByName("test-workspace");

		await workspace.setSecret("github-token", "ghp_abc123", { proxyOnly: true });
		const value = await workspace.getSecret("github-token");
		const list = await workspace.listSecrets();

		return Response.json({ value, list });
	},
};
