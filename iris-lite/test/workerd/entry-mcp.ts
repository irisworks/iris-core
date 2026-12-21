// A minimal Worker around the real mcp-bridge code (src/mcp/mcp-bridge.ts): proves, in actual workerd, that the
// MCP client really discovers and calls an external server's tools using the real CfWorkerJsonSchemaValidator
// (IRIS-335 was that this validator path crashes with "Code generation from strings disallowed" in a real
// deployed Worker, something no plain-Node test can reproduce, since Node has no such restriction).
import { mcpBridge, type McpSecretReader } from "../../src/mcp/mcp-bridge";
import type { McpServerRow } from "../../src/mcp/mcp-store";

interface RequestBody {
	servers: McpServerRow[];
	secrets?: Record<string, string>;
	call?: { tool: string; args?: Record<string, unknown> };
}

export default {
	async fetch(request: Request): Promise<Response> {
		const body = (await request.json()) as RequestBody;
		const secretMap = body.secrets ?? {};
		const secrets: McpSecretReader = { get: async (name) => secretMap[name] };
		const { tools, ready } = await mcpBridge(body.servers, secrets);
		const toolNames = tools.map((t) => t.name);
		let callResult: unknown;
		if (body.call) {
			const tool = tools.find((t) => t.name === body.call?.tool);
			callResult = tool
				? await tool.execute(body.call.args ?? {}, undefined as never, undefined as never)
				: { notFound: true };
		}
		return Response.json({ ready, toolNames, callResult });
	},
};
