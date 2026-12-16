import type { Env } from "../env";
import type { Capability } from "./types";

// `shell` when the opt-in container sandbox is on, `browser`/`code` gated on their Cloudflare
// bindings, and `mcp:<server>` for each MCP server configured this deploy that was actually
// reachable this wake (readyMcpServers) - unreachable or unconfigured servers never grant it.
// The browser tool needs both `BROWSER` and `LOADER`, as in IrisChannel.
export function detectCapabilities(
	env: Pick<Env, "IRIS_SANDBOX_ENABLED" | "BROWSER" | "LOADER">,
	readyMcpServers: readonly string[] = [],
): ReadonlySet<Capability> {
	const capabilities = new Set<Capability>();
	if (env.IRIS_SANDBOX_ENABLED === "true") capabilities.add("shell");
	if (env.BROWSER !== undefined && env.LOADER !== undefined) capabilities.add("browser");
	if (env.LOADER !== undefined) capabilities.add("code");
	for (const server of readyMcpServers) capabilities.add(`mcp:${server}`);
	return capabilities;
}

export function skillAvailable(skill: { requires?: readonly Capability[] }, capabilities: ReadonlySet<Capability>): boolean {
	return (skill.requires ?? []).every((requirement) => capabilities.has(requirement));
}
