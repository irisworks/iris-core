import type { IrisChannel } from "./agent/iris-channel";
import type { LangfuseEnv } from "./observability/langfuse";
import type { IrisWorkspace } from "./agent/iris-workspace";
import type { BrowserBinding } from "agents/browser";

// Every binding and variable the Worker will ever need. Later tickets read
// from this one interface instead of declaring their own.
export interface Env extends LangfuseEnv {
	IRIS_CHANNEL: DurableObjectNamespace<IrisChannel>;
	IRIS_WORKSPACE: DurableObjectNamespace<IrisWorkspace>;
	BROWSER?: BrowserBinding; // optional: an install on an older wrangler.jsonc has neither binding, and chat must still work
	LOADER?: WorkerLoader;
	AI: Ai;
	IRIS_API_TOKEN: string;
	IRIS_SANDBOX_ENABLED?: string;
	TELEGRAM_BOT_TOKEN?: string; // blank until Telegram is set up
	IRIS_ENCRYPTION_KEY: string;
	IRIS_MODEL_PROVIDER?: string; // defaults to the bring-your-own-key provider
	IRIS_MODEL_API_KEY?: string; // not needed for workers-ai
	IRIS_MODEL?: string; // each provider has a default
	IRIS_MODEL_REGION?: string; // Amazon Bedrock region
	IRIS_MODEL_BASE_URL?: string; // required by direct providers such as azure-foundry and custom
	IRIS_EMAIL_FROM?: string; // From address for send_email; defaults to "Iris <iris@example.com>"
	IRIS_WEB_SEARCH_PROVIDER?: string; // "ceramic" (default), "exa" or "linkup"; billed through the AI Gateway, no secret needed
}
