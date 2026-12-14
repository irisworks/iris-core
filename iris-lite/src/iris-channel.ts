import { DurableObject } from "cloudflare:workers";
import { Harness } from "@earendil-works/pi-durable";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import type { Env } from "./env";
import type { IrisExtensionOptions } from "./iris-extension";
import { irisRegistry } from "./iris-registry";
import { stubModels } from "./stub-model";

/**
 * One IrisChannel per conversation. Wraps PiHarness so it can run an AI
 * agent turn, with pi's own tables on this object's SQLite storage.
 *
 * Uses the scripted stub model for now, so a turn runs with no provider
 * key. M1.9 swaps this for the real gateway/Workers AI wiring.
 */
export class IrisChannel extends DurableObject<Env> {
	readonly #stub = stubModels();

	readonly #iris: IrisExtensionOptions = {
		// shortcut: nothing writes "transport" yet, so every conversation is "api"; Telegram (M2.5) sets it.
		transportId: () => this.ctx.storage.kv.get<string>("transport") ?? "api",
		constitutionOverride: async () => {
			try {
				const value = await this.env.IRIS_WORKSPACE.getByName("workspace").getSetting("constitution_override");
				return typeof value === "string" ? value : undefined;
			} catch (error) {
				// A broken setting must not stop the conversation: fall back to the built-in constitution.
				console.error("constitution_override unreadable, using the built-in constitution", error);
				return undefined;
			}
		},
	};

	readonly harness = new PiHarness({
		harness: ({ storage, context, instrument }) =>
			Harness.open(
				storage,
				instrument({ models: this.#stub.models, registry: irisRegistry(this.#iris) }),
				context,
			),
		// No maxTurns: no tool-round cap, matching core.
		defaults: { model: this.#stub.model },
	});
	readonly lifecycle = Lifecycle.install(this).use(this.harness);
}
