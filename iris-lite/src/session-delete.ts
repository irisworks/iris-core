import type { SessionRegistry } from "./session-registry";

/** What finishing a delete needs from outside the registry - the conversation object's own wipe, and schedules. */
export interface SessionDeleter {
	wipeConversation(id: string): Promise<void>;
	cancelSchedules(id: string): void;
}

/**
 * `false` when there is no such row at all. Safe to call again on a row
 * already `deleting` - wiping an already-empty IrisChannel is a no-op, so a
 * crash between markDeleting and remove is harmless to retry.
 */
export async function deleteSession(registry: SessionRegistry, deleter: SessionDeleter, id: string): Promise<boolean> {
	if (!registry.markDeleting(id)) return false;
	await finishDelete(registry, deleter, id);
	return true;
}

/** Finishes any row a crash left `deleting` - the "next wake" the delete state machine promises. Call before paging. */
export async function finishStaleDeletes(registry: SessionRegistry, deleter: SessionDeleter): Promise<void> {
	await Promise.all(registry.deletingIds().map((id) => finishDelete(registry, deleter, id)));
}

async function finishDelete(registry: SessionRegistry, deleter: SessionDeleter, id: string): Promise<void> {
	await deleter.wipeConversation(id);
	deleter.cancelSchedules(id);
	registry.remove(id);
}
