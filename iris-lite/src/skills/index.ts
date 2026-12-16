import type { Env } from "../env";
import { BUNDLED_SKILLS } from "./bundled";
import { detectCapabilities, skillAvailable } from "./capabilities";

export type { BundledSkill, BundledSkillResource, Capability } from "./types";
export { detectCapabilities, skillAvailable } from "./capabilities";

// Bundled skills available on this deploy. A pure function of the env's bindings and which
// MCP servers were reachable this wake, so it renders the same list for the same state.
export function availableSkills(
	env: Pick<Env, "IRIS_SANDBOX_ENABLED" | "BROWSER" | "LOADER">,
	readyMcpServers: readonly string[] = [],
): readonly (typeof BUNDLED_SKILLS)[number][] {
	const capabilities = detectCapabilities(env, readyMcpServers);
	return BUNDLED_SKILLS.filter((skill) => skillAvailable(skill, capabilities));
}
