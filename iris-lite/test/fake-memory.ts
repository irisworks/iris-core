import { applyWrite, type MemoryBackend, type MemoryScope } from "../src/agent/memory";

/** What two conversations in one workspace share. */
export function fakeWorkspace() {
	return { global: "", users: new Map<string, string>() };
}

/** A MemoryBackend over plain objects, using the real cap logic. `userId` undefined means no user layer. */
export function fakeMemory(workspace = fakeWorkspace(), userId?: string): MemoryBackend & { chat: string } {
	const state = { chat: "" };
	const get = (scope: MemoryScope) =>
		scope === "global" ? workspace.global : scope === "chat" ? state.chat : userId === undefined ? undefined : (workspace.users.get(userId) ?? "");
	return {
		get chat() {
			return state.chat;
		},
		read: async (scope) => get(scope),
		write: async (scope, mode, content) => {
			const current = get(scope);
			if (current === undefined) return "This conversation has no user memory.";
			const result = applyWrite(current, mode, content);
			if ("error" in result) return result.error;
			if (scope === "global") workspace.global = result.content;
			else if (scope === "chat") state.chat = result.content;
			else workspace.users.set(userId!, result.content);
			return undefined;
		},
	};
}
