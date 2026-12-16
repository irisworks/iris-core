import type { BundledSkill } from "./types";

// Always available: no runtime capability is needed to write instructions.
export const SELF_EXTEND: BundledSkill = {
	name: "self-extend",
	description: "Define the protocol Iris follows when it notices it needs a capability it doesn't have yet.",
	body: `# Skill: self-extend

Protocol for noticing a missing capability and saying so clearly, rather than
improvising around it.

## The protocol

1. **Identify the need** - what action are you trying to take that you can't do yet?
2. **Say so plainly** - tell the user what's missing and what it would take to add it
   (a new secret, a new binding, a new bundled skill in a future deploy of this package).
3. **Never fake it** - do not pretend an action succeeded, or silently skip it.

In v1, Lite's skills are bundled into the \`@irisworks/iris-lite\` package itself and
read at build time: there is no way to add a skill from inside a running conversation.
Adding one means editing the package's source and redeploying.
`,
};
