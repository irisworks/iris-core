import type { Env } from "../env";
import { BUNDLED_SKILLS } from "./bundled";
import { detectCapabilities, skillAvailable } from "./capabilities";

export type { BundledSkill, BundledSkillResource, Capability } from "./types";
export { detectCapabilities, skillAvailable } from "./capabilities";

// Bundled skills available on this deploy, in a fixed order: filtering is a pure function
// of the env's bindings, so this renders the same list for the same deploy every time.
export function availableSkills(env: Pick<Env, "IRIS_SANDBOX_ENABLED" | "BROWSER" | "LOADER">): readonly (typeof BUNDLED_SKILLS)[number][] {
	const capabilities = detectCapabilities(env);
	return BUNDLED_SKILLS.filter((skill) => skillAvailable(skill, capabilities));
}
