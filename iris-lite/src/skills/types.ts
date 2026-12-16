// A skill is offered only when every one of its requirements is available on this deploy.
export type Capability = "shell" | "browser" | "code" | `mcp:${string}`;

export interface BundledSkillResource {
	readonly path: string;
	readonly content: string;
}

// Bundled skills ship as plain TypeScript modules (string constants), read at build time;
// there is no filesystem to read `SKILL.md` files from at runtime.
export interface BundledSkill {
	readonly name: string;
	readonly description: string;
	readonly requires?: readonly Capability[];
	readonly body: string;
	readonly resources?: readonly BundledSkillResource[];
}
