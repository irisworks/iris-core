/**
 * Pure command classifier for the bash tool policy (issue #131). No imports, so
 * Iris Lite can use it through `@irisworks/iris-runtime/bash-classify`.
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
//
// This was two regexes (`\brm\b[^;&|\n]*\s<flag>\b[^;&|\n]*\s\/<tail>`), which CodeQL flags
// as polynomial-time on long crafted input (several adjacent quantifiers overlap on
// whitespace and letters). The scanner below accepts exactly the same strings in
// linear time. Reading guide, same as the old pattern: after an `rm` word, a run of
// non-separator chars (not `;` `&` `|` `\n`) then ONE whitespace char (a `\n` counts
// here) then a flag (`-<letters containing r or f>`, `--recursive`, `--force`) ending at
// a word boundary; then again a separator-free run, one whitespace char, and `/`
// followed by `*`, whitespace or end, or by a top-level dir (`/usr`, `/usr/*`, `/usr/ `).
const TOP_LEVEL_DIRS = ["bin", "boot", "dev", "etc", "home", "lib", "opt", "root", "run", "sbin", "srv", "sys", "usr", "var"];
const WORD = /\w/;
const SPACE = /\s/;
const LETTER = /[A-Za-z]/;
const isSep = (c: string) => c === ";" || c === "&" || c === "|" || c === "\n";

function rmForceRecursiveAtRoot(command: string): boolean {
	const n = command.length;
	const at = (k: number) => (k < n ? command[k] : "");
	const ws = (k: number) => k < n && SPACE.test(command[k]);
	const wordAt = (k: number) => k >= 0 && k < n && WORD.test(command[k]);

	// nextSep[k]: first separator at or after k (n when none); restWs[k]: command[k..] is all whitespace.
	const nextSep = new Int32Array(n + 2);
	const restWs = new Uint8Array(n + 2);
	nextSep[n] = nextSep[n + 1] = n;
	restWs[n] = restWs[n + 1] = 1;
	for (let k = n - 1; k >= 0; k--) {
		nextSep[k] = isSep(command[k]) ? k : nextSep[k + 1];
		restWs[k] = ws(k) && restWs[k + 1] ? 1 : 0;
	}

	// Does `/` at k start a root or top-level-dir target?
	const targetAt = (k: number): boolean => {
		if (at(k) !== "/") return false;
		const next = at(k + 1);
		if (next === "*" || k + 1 >= n || ws(k + 1)) return true; // "/", "/*", "/ ..."
		for (const dir of TOP_LEVEL_DIRS) {
			if (!command.startsWith(dir, k + 1)) continue;
			const t = k + 1 + dir.length; // just after the dir name
			if (t >= n || ws(t)) return true; // "/usr", "/usr "
			if (command[t] === "/" && (at(t + 1) === "*" || restWs[t + 1])) return true; // "/usr/*", "/usr/  "
		}
		return false;
	};

	// goodTarget[k]: smallest q >= k with whitespace at q and a target right after it.
	const NONE = n + 5;
	const goodTarget = new Int32Array(n + 2).fill(NONE);
	for (let k = n - 1; k >= 0; k--) goodTarget[k] = ws(k) && targetAt(k + 1) ? k : goodTarget[k + 1];

	// End index of a force/recursive flag starting at f (word boundary required after it), or -1.
	const flagEnd = (f: number): number => {
		if (at(f) !== "-") return -1;
		if (at(f + 1) === "-") {
			for (const long of ["--recursive", "--force"]) {
				if (command.startsWith(long, f)) return wordAt(f + long.length) ? -1 : f + long.length;
			}
			return -1;
		}
		let j = f + 1;
		let hasRf = false;
		while (j < n && LETTER.test(command[j])) {
			if (command[j] === "r" || command[j] === "f") hasRf = true;
			j++;
		}
		return hasRf && !wordAt(j) ? j : -1;
	};

	// goodFlag[k]: smallest p >= k with whitespace at p, a flag after it, and a target later in the same run.
	const goodFlag = new Int32Array(n + 2).fill(NONE);
	for (let k = n - 1; k >= 0; k--) {
		let ok = false;
		if (ws(k)) {
			const e = flagEnd(k + 1);
			ok = e >= 0 && goodTarget[e] <= nextSep[e];
		}
		goodFlag[k] = ok ? k : goodFlag[k + 1];
	}

	for (let i = command.indexOf("rm"); i !== -1; i = command.indexOf("rm", i + 1)) {
		if (wordAt(i - 1) || wordAt(i + 2)) continue; // \brm\b
		if (goodFlag[i + 2] <= nextSep[i + 2]) return true;
	}
	return false;
}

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

	if (rmForceRecursiveAtRoot(command)) {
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

