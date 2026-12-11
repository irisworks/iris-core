// Every binding and variable the Worker will ever need. Later tickets read
// from this one interface instead of declaring their own.
export interface Env {
	IRIS_CHANNEL: DurableObjectNamespace;
	IRIS_WORKSPACE: DurableObjectNamespace;
	AI: Ai;
	IRIS_API_TOKEN: string;
	TELEGRAM_BOT_TOKEN: string;
	IRIS_ENCRYPTION_KEY: string;
	IRIS_MODEL_PROVIDER: string;
	IRIS_MODEL_API_KEY: string;
	IRIS_MODEL: string;
}
