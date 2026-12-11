import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

/**
 * Exactly one per app, addressed as `env.IRIS_WORKSPACE.getByName("workspace")`.
 * Empty RPC surface for now - the session registry (M1.7), secrets (M1.6),
 * and settings/schedules fill it in.
 */
export class IrisWorkspace extends DurableObject<Env> {}
