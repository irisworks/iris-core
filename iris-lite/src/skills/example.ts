import type { BundledSkill } from "./types";

// Demonstrates a skill with a bundled resource file, gated on the `code` capability
// (the `LOADER` binding) so the acceptance test has a skill that is hidden/listed by
// whether that binding is configured - this skill never actually runs a script.
export const EXAMPLE: BundledSkill = {
	name: "example",
	description: "A worked example of a skill with a bundled resource file. Use when asked how skills with resources work.",
	requires: ["code"],
	body: `# Skill: example

A worked example skill, for reference. It bundles one resource file,
\`notes.md\`: read it with \`read_skill_resource\` when asked what this skill
demonstrates.
`,
	resources: [
		{
			path: "notes.md",
			content: `# Notes

This file ships inside the \`@irisworks/iris-lite\` package and is read with
\`read_skill_resource\`, not from a filesystem: Workers have none at runtime.
`,
		},
	],
};
