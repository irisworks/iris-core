import { DurableObject } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai";
import { Harness } from "@earendil-works/pi-durable";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import type { Env } from "./env";
import { irisRegistry } from "./iris-registry";

/**
 * One IrisChannel per conversation. Wraps PiHarness so it can run an AI
 * agent turn, with pi's own tables on this object's SQLite storage.
 *
 * No default model yet: M1.9 wires up real model access and sets
 * `defaults.model`. Until then, a session needs `session.setModel()`
 * before it can answer.
 */
export class IrisChannel extends DurableObject<Env> {
	readonly harness = new PiHarness({
		harness: ({ storage, context, instrument }) =>
			Harness.open(
				storage,
				instrument({ models: createModels(), registry: irisRegistry() }),
				context,
			),
		// No maxTurns: no tool-round cap, matching core.
	});
	readonly lifecycle = Lifecycle.install(this).use(this.harness);
}
