import { defineExtension, section } from "@earendil-works/pi-durable";
import "@irisworks/iris-runtime/telegram-format"; // registers the telegram prompt profile
import { getPromptProfile } from "@irisworks/iris-runtime/transport-types";
import { CONSTITUTION } from "./constitution";

export interface IrisExtensionOptions {
	/** The conversation's transport; "api" when it has none. */
	transportId(): string;
	/** The workspace's `constitution_override` setting, when set. */
	constitutionOverride(): Promise<string | undefined>;
}

const API_CHANNEL = "You are talking through the Iris Lite API. Reply in plain Markdown.";

// The one extension that supplies Lite's system prompt. Every section must render the
// same text for the same state (no timestamps, no random ids): Pi stores a new system
// entry only when a section's text changes, so unchanged sections cost nothing.
export function irisExtension(options: IrisExtensionOptions) {
	return defineExtension({
		name: "iris",
		sections: [
			section("constitution", async () => (await options.constitutionOverride())?.trim() || CONSTITUTION),
			section("channel", () => getPromptProfile(options.transportId())?.formattingSection ?? API_CHANNEL),
			// The skills ticket fills this in; undefined leaves the section out until then.
			section("skills", () => undefined),
		],
	});
}
