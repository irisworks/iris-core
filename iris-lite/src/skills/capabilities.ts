import type { Env } from "../env";
import type { Capability } from "./types";

// Lite never has a shell (no sandbox) and no MCP servers configured in v1; only `browser`
// and `code` can ever be available, gated on their Cloudflare bindings.
export function detectCapabilities(env: Pick<Env, "BROWSER" | "LOADER">): ReadonlySet<Capability> {
	const capabilities = new Set<Capability>();
	if (env.BROWSER !== undefined) capabilities.add("browser");
	if (env.LOADER !== undefined) capabilities.add("code");
	return capabilities;
}

export function skillAvailable(skill: { requires?: readonly Capability[] }, capabilities: ReadonlySet<Capability>): boolean {
	return (skill.requires ?? []).every((requirement) => capabilities.has(requirement));
}
