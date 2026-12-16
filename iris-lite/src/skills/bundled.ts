import { EXAMPLE } from "./example";
import { SELF_EXTEND } from "./self-extend";
import type { BundledSkill } from "./types";

// Core's skills are bash scripts and none run in a Worker as they are. The built-in tools
// replace get-secret, set-secret, schedule, store-file and mcp; firecracker-agent,
// spawn-agent, upgrade-iris, serve-public, status and self-heal manage a VM and are
// dropped. Only the instruction-only ones are bundled for v1.
export const BUNDLED_SKILLS: readonly BundledSkill[] = [SELF_EXTEND, EXAMPLE];
