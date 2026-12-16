import { createRegistry, type Registry } from "@earendil-works/pi-durable";
import { skills } from "agents/harness/pi";
import * as agentSkills from "agents/skills";
import type { Env } from "../env";
import { irisExtension, type IrisExtensionOptions } from "./iris-extension";
import { availableSkills } from "../skills";

// Called fresh per object; a shared registry would leak state across conversations.
export async function irisRegistry(options: IrisExtensionOptions, env: Pick<Env, "IRIS_SANDBOX_ENABLED" | "BROWSER" | "LOADER">): Promise<Registry> {
	const registry = createRegistry();
	registry.install(irisExtension(options));
	const source = agentSkills.manifest({
		id: "bundled",
		skills: availableSkills(env).map((skill) => ({
			name: skill.name,
			description: skill.description,
			body: skill.body,
			resources: skill.resources ? [...skill.resources] : undefined,
		})),
	});
	registry.install(await skills([source]));
	return registry;
}
