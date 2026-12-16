import type { Workspace } from "@cloudflare/computer";
import { CodemodeBackend } from "@cloudflare/computer/backends/codemode";
import { defineTool } from "@earendil-works/pi-durable";
import { int, obj, opt, str, unknown } from "@earendil-works/pi-schema";

/** Workers block `eval` and `new Function`, so model-written code runs in a separate Dynamic Worker instead. */
export const RUN_CODE_DEFAULT_TIMEOUT_MS = 60_000;
export const RUN_CODE_MAX_TIMEOUT_MS = 180_000;
/** The most text of each part (result, stdout, stderr) that enters the transcript. */
export const RUN_CODE_MAX_OUTPUT_CHARS = 16_000;

/**
 * The backend `run_code` executes on. It has no network (the backend's default egress is none), no access to
 * this Worker's secrets or bindings (the isolate is given only the conversation's files), and its own
 * timeout limits. A run is not resumed if the object restarts under it.
 */
export function runCodeBackend(loader: WorkerLoader): CodemodeBackend {
	return new CodemodeBackend({
		loader,
		defaultTimeoutMs: RUN_CODE_DEFAULT_TIMEOUT_MS,
		maxTimeoutMs: RUN_CODE_MAX_TIMEOUT_MS,
		onInterrupt: "fail",
	});
}

function clip(text: string): string {
	return text.length > RUN_CODE_MAX_OUTPUT_CHARS ? `${text.slice(0, RUN_CODE_MAX_OUTPUT_CHARS)}\n... (cut at ${RUN_CODE_MAX_OUTPUT_CHARS} characters)` : text;
}

/** Runs `code` (an ES module whose default export gets `input`) and describes the outcome for the model. */
export async function runCode(
	workspace: Pick<Workspace, "runtime">,
	args: { code: string; input?: unknown; timeoutSeconds?: number },
): Promise<{ text: string; isError: boolean }> {
	const requested = (args.timeoutSeconds ?? RUN_CODE_DEFAULT_TIMEOUT_MS / 1000) * 1000;
	// A value that is not a finite number falls back to the default instead of skipping the cap.
	const timeoutMs = Number.isFinite(requested) ? Math.min(Math.max(requested, 1000), RUN_CODE_MAX_TIMEOUT_MS) : RUN_CODE_DEFAULT_TIMEOUT_MS;
	let result;
	try {
		const handle = await workspace.runtime.exec(args.code, {
			backend: "codemode",
			encoding: "utf8",
			input: args.input as never,
			timeoutMs,
			onInterrupt: "fail",
		});
		result = await handle.result();
	} catch (error) {
		// The isolate could not start or the run was interrupted: say so, with the reason, as a result the model can act on.
		return { text: `The code could not be run: ${error instanceof Error ? error.message : String(error)}`, isError: true };
	}

	const parts = [`Status: ${result.status} (exit code ${result.exitCode})`];
	if (result.value !== undefined) parts.push(`Result:\n${clip(JSON.stringify(result.value, null, 2) ?? String(result.value))}`);
	if (result.stdout) parts.push(`stdout:\n${clip(result.stdout)}`);
	if (result.stderr) parts.push(`stderr:\n${clip(result.stderr)}`);
	return { text: parts.join("\n\n"), isError: result.status !== "completed" || result.exitCode !== 0 };
}

export function runCodeTool(workspace: Pick<Workspace, "runtime">) {
	return defineTool({
		name: "run_code",
		description:
			`Run JavaScript you write in a separate, locked-down Worker. The code is an ES module: export a default function; it is called with \`input\`, and what it returns comes back as the result. console.log output comes back as stdout. It has no network and no access to Iris's secrets, and can read and write this conversation's files with node:fs. Default timeout ${RUN_CODE_DEFAULT_TIMEOUT_MS / 1000} s, maximum ${RUN_CODE_MAX_TIMEOUT_MS / 1000} s (timeoutSeconds).`,
		parameters: obj({ code: str(), input: opt(unknown()), timeoutSeconds: opt(int()) }),
		// The code can have effects (it writes files), so a call cut off by a restart is reported, not run again.
		replay: "unsafe",
		execute: async (args) => {
			const result = await runCode(workspace, args);
			return { output: [{ type: "text", text: result.text }], isError: result.isError };
		},
	});
}
