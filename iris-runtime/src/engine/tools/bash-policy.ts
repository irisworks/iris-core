import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import * as log from "../log.js";
import { AFFIRMATION_RE, classifyCommand, type PolicyDecision } from "./bash-classify.js";

export { AFFIRMATION_RE, classifyCommand, type PolicyDecision };

/**
 * Bash tool policy layer (issue #131): hard refusals, human confirmation for
 * destructive commands, and an append-only command audit log.
 *
 * Scope note: shell pattern-matching is NOT a security boundary — it is
 * trivially bypassed by an adversarial model or injected instruction. The real
 * boundary is the uid, systemd confinement, and network rules. This layer
 * catches accidents and low-effort injection, and gives operators forensics
 * via the audit log. See docs/bash-policy.md — do not oversell it.
 */

/** `IRIS_BASH_POLICY=off` disables refusals and confirmations (audit stays on). */
export function bashPolicyEnabled(): boolean {
	return process.env.IRIS_BASH_POLICY !== "off";
}

// ── Confirmation state (conversational approval across turns) ───────────────

interface PendingConfirmation {
	commandHash: string;
	requestedAt: number;
}

// Per channel: the last command that was held for confirmation. A repeat of
// the exact same command after an explicit human "yes" in the channel log is
// allowed once. In-memory by design — a restart clears pending requests and
// the model must simply ask again.
const pendingConfirmations = new Map<string, PendingConfirmation>();

function commandHash(command: string): string {
	return createHash("sha256").update(command).digest("hex").slice(0, 16);
}

/** Record that a command was held for confirmation in this channel. */
export function recordConfirmationRequest(channelId: string, command: string): void {
	pendingConfirmations.set(channelId, { commandHash: commandHash(command), requestedAt: Date.now() });
}

/**
 * True when the model re-runs exactly the command that was previously held in
 * this channel AND a human (non-bot) message posted to the channel log since
 * then matches an affirmation. Consumes the grant on success.
 */
export function isConfirmedByHuman(channelId: string, command: string, channelDir: string): boolean {
	const pending = pendingConfirmations.get(channelId);
	if (!pending || pending.commandHash !== commandHash(command)) return false;
	if (!hasHumanAffirmationSince(channelDir, pending.requestedAt)) return false;
	pendingConfirmations.delete(channelId);
	return true;
}

/**
 * Scan <channelDir>/log.jsonl for a non-bot message recorded after `sinceMs`
 * whose text starts with an affirmation. ANY affirming message since the
 * request counts — a later unrelated reply does not revoke an earlier "yes".
 * Fails closed: any read/parse error means "no affirmation".
 */
export function hasHumanAffirmationSince(channelDir: string, sinceMs: number): boolean {
	try {
		const logPath = join(channelDir, "log.jsonl");
		if (!existsSync(logPath)) return false;
		const lines = readFileSync(logPath, "utf-8").split("\n");
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i].trim();
			if (!line) continue;
			let entry: { date?: string; text?: string; isBot?: boolean };
			try {
				entry = JSON.parse(line) as typeof entry;
			} catch {
				continue;
			}
			const entryMs = entry.date ? Date.parse(entry.date) : NaN;
			// Strictly earlier entries predate the request; same-millisecond
			// timestamps count as "after" so a fast reply isn't missed.
			if (!Number.isFinite(entryMs) || entryMs < sinceMs) continue;
			if (entry.isBot) continue;
			if (AFFIRMATION_RE.test(entry.text ?? "")) return true;
		}
		return false;
	} catch {
		return false;
	}
}

// ── Append-only audit log ────────────────────────────────────────────────────

export interface AuditEntry {
	channelId: string;
	command: string;
	decision: "executed" | "denied" | "confirmation-required" | "confirmed";
	exitCode?: number | null;
}

export function resolveAuditLogPath(workspaceDir: string): string {
	return process.env.IRIS_BASH_AUDIT_FILE || join(workspaceDir, "meta", "bash-audit.log");
}

/**
 * Append one JSONL entry to the audit log. Always opens in append mode ('a')
 * and never rewrites existing content — tamper resistance comes from the
 * deployment setup (root-owned directory + `chattr +a`, see docs/bash-policy.md),
 * but even without it this writer must never truncate. Failures are logged and
 * swallowed: auditing must not break command execution.
 */
export function appendAuditEntry(logPath: string, entry: AuditEntry): void {
	try {
		// The meta/ (or custom) parent may not exist on first use — create it once
		// here rather than failing the very command that needed auditing.
		mkdirSync(dirname(logPath), { recursive: true });
		appendFileSync(logPath, `${JSON.stringify({ date: new Date().toISOString(), ...entry })}\n`, { flag: "a" });
	} catch (err) {
		log.logWarning("Failed to append bash audit entry", err instanceof Error ? err.message : String(err));
	}
}
