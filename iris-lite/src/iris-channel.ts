import { DurableObject } from "cloudflare:workers";
import { Harness } from "@earendil-works/pi-durable";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import type { Env } from "./env";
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

	readonly harness = new PiHarness({
		harness: ({ storage, context, instrument }) =>
			Harness.open(
				storage,
				instrument({ models: this.#stub.models, registry: irisRegistry() }),
				context,
			),
		// No maxTurns: no tool-round cap, matching core.
		defaults: { model: this.#stub.model },
	});
	readonly lifecycle = Lifecycle.install(this).use(this.harness);
}
