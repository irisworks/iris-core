/**
 * Pure command classifier for the bash tool policy (issue #131). No imports, so
 * Iris Lite can use it through `@iris-core/runtime/bash-classify`.
 * The confirmation state and audit log stay in bash-policy.ts (they use fs).
 *
 * Scope note: shell pattern-matching is NOT a security boundary. See
 * docs/bash-policy.md.
 */

export interface PolicyDecision {
	action: "deny" | "confirm" | "allow";
	reason?: string;
}

// ── Hard refusals (no prompt) ────────────────────────────────────────────────

// Secret files. Negative lookahead keeps near-misses like `.env.example` or
// `secret.keyboard` allowed; a preceding boundary char avoids matching inside
// longer names (`my.env`).
const DENY_SECRET_FILE_PATTERNS: RegExp[] = [
	/(^|[^\w.-])\.env(?![\w.-])/,
	/(^|[^\w.-])secret\.key(?![\w.-])/,
	/(^|[^\w.-])secrets\.json\.enc(?![\w.-])/,
	/(^|[^\w.-])agents\.json(?![\w.-])/,
];

// Cloud metadata endpoints (AWS/GCP/Azure/Hetzner link-local metadata services).
const DENY_METADATA_PATTERNS: RegExp[] = [
	/169\.254\.169\.254/,
	/metadata\.google\.internal/i,
	/100\.100\.100\.100/,
];

// ── Confirmation required ────────────────────────────────────────────────────

// rm with force/recursive flags targeting / itself or top-level system dirs.
const CONFIRM_RM_ROOT = /\brm\b[^;&|\n]*\s(?:-[A-Za-z]*[rf][A-Za-z]*|--recursive|--force)\b[^;&|\n]*\s\/(?:\*|\s|$)/;
const TOP_LEVEL_DIRS = "(?:bin|boot|dev|etc|home|lib|opt|root|run|sbin|srv|sys|usr|var)";
const CONFIRM_RM_TOP_LEVEL = new RegExp(`\\brm\\b[^;&|\\n]*\\s(?:-[A-Za-z]*[rf][A-Za-z]*|--recursive|--force)\\b[^;&|\\n]*\\s\\/${TOP_LEVEL_DIRS}(?:\\/\\*|\\/\\s*$|\\s|$)`);

const CONFIRM_MKFS = /\bmkfs(\.\w+)?\b/;
const CONFIRM_DD_TO_DEVICE = /\bdd\b[^;&|\n]*\bof=\/dev\//;
const CONFIRM_TERRAFORM_DESTROY = /\bterraform\s+destroy\b/;

const GIT_PUSH_FORCE = /\bgit\s+push\b[^;&|\n]*(--force\b|--force-with-lease\b|\s-f\b|\s\+(?=\S))/;
const PROTECTED_BRANCH = /\b(origin\s+|upstream\s+)?(main|master|release\/[\w.-]+)\b/;

// Sensitive system files paired with something that writes to them — reading
// /etc/passwd stays allowed.
const SENSITIVE_SYSTEM_FILES = /(\/etc\/passwd\b|\bsudoers\b|\bauthorized_keys\b|\bsshd_config\b)/;
const WRITE_PRIMITIVE =
	/(>|>>|\btee\b|\bsed\b[^;&|\n]*\s-i\b|\bcp\b|\bmv\b|\btouch\b|\bchmod\b|\bchown\b|\bchgrp\b|\busermod\b|\buseradd\b|\buserdel\b|\bvisudo\b|\btruncate\b|\binstall\b)/;

const CONFIRM_SYSTEMCTL_IRIS = /\bsystemctl\s+(disable|mask)\b[^;&|\n]*\biris\.service\b/;

/**
 * Classify a command against the policy lists. Pure string matching — see the
 * scope note at the top of this file before trusting it with anything real.
 */
export function classifyCommand(command: string): PolicyDecision {
	for (const pattern of DENY_SECRET_FILE_PATTERNS) {
		if (pattern.test(command)) {
			return { action: "deny", reason: "command references a secret file (.env, secret.key, secrets.json.enc, agents.json)" };
		}
	}
	for (const pattern of DENY_METADATA_PATTERNS) {
		if (pattern.test(command)) {
			return { action: "deny", reason: "command targets a cloud instance metadata endpoint" };
		}
	}

	if (CONFIRM_RM_ROOT.test(command) || CONFIRM_RM_TOP_LEVEL.test(command)) {
		return { action: "confirm", reason: "recursive forced delete at filesystem root" };
	}
	if (CONFIRM_MKFS.test(command)) return { action: "confirm", reason: "filesystem format (mkfs)" };
	if (CONFIRM_DD_TO_DEVICE.test(command)) return { action: "confirm", reason: "raw write to a block device (dd of=/dev/*)" };
	if (CONFIRM_TERRAFORM_DESTROY.test(command)) return { action: "confirm", reason: "terraform destroy" };
	if (GIT_PUSH_FORCE.test(command)) {
		const pushPart = command.slice(command.indexOf("git push"));
		if (PROTECTED_BRANCH.test(pushPart)) {
			return { action: "confirm", reason: "force push to a protected branch" };
		}
	}
	if (SENSITIVE_SYSTEM_FILES.test(command) && WRITE_PRIMITIVE.test(command)) {
		return { action: "confirm", reason: "write to sensitive system/auth configuration" };
	}
	if (CONFIRM_SYSTEMCTL_IRIS.test(command)) {
		return { action: "confirm", reason: "disabling or masking iris.service" };
	}

	return { action: "allow" };
}

export const AFFIRMATION_RE =
	/^\s*(yes|yep|yeah|y|approve|approved|approving|confirm|confirmed|go ahead|goahead|proceed|ok|okay|do it|run it|sounds good|lgtm|sure|allowed|granted)\b/i;

