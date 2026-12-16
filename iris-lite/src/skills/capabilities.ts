import type { Env } from "../env";
import type { Capability } from "./types";

// No MCP servers are configured in v1, so only `shell`, `browser` and `code` can ever be
// available: `shell` when the opt-in container sandbox is on, `browser`/`code` gated on
// their Cloudflare bindings. The browser tool needs both `BROWSER` and `LOADER`, as in IrisChannel.
export function detectCapabilities(env: Pick<Env, "IRIS_SANDBOX_ENABLED" | "BROWSER" | "LOADER">): ReadonlySet<Capability> {
	const capabilities = new Set<Capability>();
	if (env.IRIS_SANDBOX_ENABLED === "true") capabilities.add("shell");
	if (env.BROWSER !== undefined && env.LOADER !== undefined) capabilities.add("browser");
	if (env.LOADER !== undefined) capabilities.add("code");
	return capabilities;
}

export function skillAvailable(skill: { requires?: readonly Capability[] }, capabilities: ReadonlySet<Capability>): boolean {
	return (skill.requires ?? []).every((requirement) => capabilities.has(requirement));
}
