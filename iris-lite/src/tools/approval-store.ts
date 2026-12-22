import type { TaskId } from "@earendil-works/pi-durable";
import { approvalDecision, type ApprovalRequest } from "./approval";
import type { SqlStorage } from "../secrets/secret-store";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_COMMAND_CHARS = 3000;

/** Where a request is shown and who may answer it; the conversation fills this in. */
export interface ApprovalDelivery {
	/** This conversation's chat, and the claimed owner's chat. Approvals are for the owner's private chat only. */
	chatId: number | undefined;
	ownerChatId: unknown;
	redact(text: string): string;
	/** Sends the prompt and returns its Telegram message id. */
	send(text: string, html?: boolean): Promise<number>;
}

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Telegram HTML: the model's own one-line description (its `// Step:` comment) and the policy's reason up front, the
 * code collapsed below. The description is labelled as Iris's, because the model wrote it; the code is the fact.
 */
function browserPrompt(code: string, reason: string, note: string): string {
	const step = /^\s*(?:async\s*\(\)\s*=>\s*\{\s*)?\/\/\s*Step:\s*(.+)$/m.exec(code)?.[1].trim().slice(0, 200);
	return [
		"🔐 <b>Iris needs your OK for a browser step</b>",
		"",
		`<b>Iris says:</b> ${step ? escapeHtml(step) : "no description given, check the code below"}`,
		`<b>Why it asks:</b> ${escapeHtml(reason)}`,
		"",
		"Tap <b>Approve</b> or <b>Deny</b> below. It expires in 24 hours.",
		...(note ? [escapeHtml(note.trim())] : []),
		"",
		"<b>Code</b> (tap to expand):",
		`<blockquote expandable>${escapeHtml(code)}</blockquote>`,
	].join("\n");
}

/** The one pending command approval of a conversation, and the Telegram updates already used to answer it. */
export class ApprovalStore {
	constructor(
		private readonly sql: SqlStorage,
		private readonly signal: (taskId: TaskId, key: string, approved: boolean) => Promise<string>,
	) {
		sql.exec(
			"CREATE TABLE IF NOT EXISTS iris_command_approvals (task_id TEXT PRIMARY KEY, signal_key TEXT NOT NULL, expires_at INTEGER NOT NULL, notified INTEGER NOT NULL DEFAULT 0, approval_message_id INTEGER)",
		);
		sql.exec("CREATE TABLE IF NOT EXISTS iris_approval_updates (update_id TEXT PRIMARY KEY, handled_at INTEGER NOT NULL)");
	}

	/** Whether this update answered the pending request (so it is not a prompt). Only a direct reply to the request's message counts. */
	async respond(text: string, replyToMessageId: number | undefined, operationId: string): Promise<boolean> {
		this.sql.exec("DELETE FROM iris_approval_updates WHERE handled_at <= ?", Date.now() - DAY_MS);
		if (this.sql.exec("SELECT update_id FROM iris_approval_updates WHERE update_id = ?", operationId).toArray().length) return true;
		const approved = approvalDecision(text);
		if (approved === undefined || !Number.isSafeInteger(replyToMessageId)) return false;
		const pending = this.sql
			.exec("SELECT task_id, signal_key FROM iris_command_approvals WHERE expires_at > ? AND approval_message_id = ?", Date.now(), replyToMessageId)
			.toArray() as { task_id: TaskId; signal_key: string }[];
		if (pending.length !== 1) return false;
		const result = await this.signal(pending[0].task_id, pending[0].signal_key, approved);
		// An unrecognised result is logged and answered 200, or Telegram would retry this update forever; the request stays open.
		if (!["delivered", "duplicate", "closed", "not_found"].includes(result)) {
			console.error("unrecognised command approval signal result", result);
			return true;
		}
		this.sql.exec("INSERT OR IGNORE INTO iris_approval_updates VALUES (?, ?)", operationId, Date.now());
		this.close(String(pending[0].task_id));
		return true;
	}

	async request(request: ApprovalRequest, delivery: ApprovalDelivery): Promise<void> {
		if (delivery.chatId === undefined || delivery.chatId <= 0 || delivery.ownerChatId !== delivery.chatId) {
			throw new Error("Command approvals are available only in the owner's private Telegram chat.");
		}
		const what = request.kind === "browser action" ? "browser action" : "command";
		if (request.command.length > MAX_COMMAND_CHARS) throw new Error(`The ${what} is too long to show safely in an approval request.`);
		const command = delivery.redact(request.command);
		const redactionNote = command === request.command ? "" : "\n[Stored secret values are redacted.]";

		this.sql.exec("DELETE FROM iris_command_approvals WHERE expires_at <= ?", Date.now());
		const taskId = String(request.taskId);
		if (this.sql.exec("SELECT task_id FROM iris_command_approvals WHERE task_id != ? LIMIT 1", taskId).toArray().length) {
			throw new Error(`Another ${what} is already waiting for approval in this conversation.`);
		}
		this.sql.exec("INSERT OR IGNORE INTO iris_command_approvals (task_id, signal_key, expires_at) VALUES (?, ?, ?)", taskId, request.key, request.expiresAt);
		const row = this.sql.exec("SELECT notified FROM iris_command_approvals WHERE task_id = ?", taskId).toArray()[0] as { notified: number } | undefined;
		if (row?.notified) return;

		try {
			const messageId =
				request.kind === "browser action"
					? await delivery.send(browserPrompt(command, request.reason, redactionNote), true)
					: await delivery.send(`Iris needs approval to run this command:\n${command}${redactionNote}\nReason: ${request.reason}\nTap Approve or Deny below (or reply yes or no). This request expires in 24 hours.`);
			this.sql.exec("UPDATE iris_command_approvals SET notified = 1, approval_message_id = ? WHERE task_id = ?", messageId, taskId);
		} catch {
			this.close(taskId);
			throw new Error("Could not deliver the command approval request to Telegram.");
		}
	}

	/** Whether a run is waiting on the owner right now. */
	hasPending(): boolean {
		return this.sql.exec("SELECT task_id FROM iris_command_approvals WHERE expires_at > ? LIMIT 1", Date.now()).toArray().length > 0;
	}

	/** A stopped or reset conversation has nothing left to approve; a leftover row would refuse the next request. */
	clear(): void {
		this.sql.exec("DELETE FROM iris_command_approvals");
	}

	close(taskId: string): void {
		this.sql.exec("DELETE FROM iris_command_approvals WHERE task_id = ?", taskId);
	}
}
