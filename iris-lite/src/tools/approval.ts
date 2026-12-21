import { defineSignal, hook, ToolTask, type TaskId } from "@earendil-works/pi-durable";
import { bool, obj } from "@earendil-works/pi-schema";
import { classifyCommand } from "@irisworks/iris-runtime/bash-classify";

export const APPROVAL_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export const CommandApproval = defineSignal({
	name: "iris.command-approval",
	version: 1,
	schema: obj({ approved: bool() }),
});

export interface ApprovalRequest {
	taskId: TaskId;
	key: string;
	command: string;
	reason: string;
	expiresAt: number;
}

export interface ApprovalBackend {
	request(request: ApprovalRequest): Promise<void>;
	close(taskId: TaskId): Promise<void>;
	/**
	 * Whether this conversation can ask for approval at all, checked fresh for every confirm-class command
	 * (IRIS-348): a risky command ran once in a Telegram group with no approval prompt and no refusal, with
	 * `bashTool`'s own backstop never catching it because it trusted a boolean computed once at extension
	 * build time instead of re-checking per call. `request()` already refuses correctly when actually asked,
	 * but something between the model's tool call and that check let the command through at least once
	 * without ever reaching it. This is independent, so a bug in the request/signal path cannot bypass it.
	 */
	canAsk(): Promise<boolean>;
}

const APPROVAL_RE = /^\s*(yes|approve)[.!]?\s*$/i;
const DENIAL_RE = /^\s*(no|deny)[.!]?\s*$/i;

export function approvalDecision(text: string): boolean | undefined {
	if (APPROVAL_RE.test(text)) return true;
	if (DENIAL_RE.test(text)) return false;
	return undefined;
}

export function commandApprovalHook(backend: ApprovalBackend) {
	return hook(ToolTask, {
		beforeTool: async (call, api, context) => {
			if (call.name !== "bash" || typeof call.arguments.command !== "string") return undefined;
			const command = call.arguments.command;
			const decision = classifyCommand(command);
			if (decision.action === "allow") return undefined;
			if (decision.action === "deny") return { block: `Command denied by policy: ${decision.reason}` };

			// Checked fresh, ahead of the signal/memo dance below (IRIS-348): refuse before anything is recorded for
			// this call, instead of only learning it's unavailable inside request()'s own throw. Same wording
			// request()'s own throw produces, so callers see one consistent message either way it is caught.
			if (!(await backend.canAsk())) {
				return { block: "Could not ask for approval: approval is not available in this conversation." };
			}

			// Each tool call is its own task, so this key (and the memos below) belong to this one call.
			const key = String(api.taskId);
			const state = await api.readSignal(CommandApproval, key, context);
			if (state?.kind === "expired") {
				await backend.close(api.taskId);
				return { block: "Command approval expired; ask the user before trying again." };
			}
			if (state?.kind === "value") {
				await backend.close(api.taskId);
				return state.value.approved ? undefined : { block: "The user did not approve this command." };
			}

			const until = await api.memo("iris.command-approval.until", api.now() + APPROVAL_TIMEOUT_MS, context);
			const requested = await api.memo<boolean>("iris.command-approval.requested", context);
			if (requested === undefined) {
				try {
					await backend.request({ taskId: api.taskId, key, command, reason: decision.reason ?? "confirmation required", expiresAt: until });
				} catch (error) {
					// Block with the reason so the agent can tell the user, instead of a throw it may retry.
					return { block: `Could not ask for approval: ${error instanceof Error ? error.message : "unknown error"}` };
				}
				await api.memo("iris.command-approval.requested", true, context);
			}
			return { sleep: { signals: [CommandApproval.key(key)], until } };
		},
		afterTool: async (call, _result, api) => {
			if (call.name === "bash") await backend.close(api.taskId);
			return undefined;
		},
	});
}
