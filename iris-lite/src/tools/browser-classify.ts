export interface BrowserDecision {
	action: "allow" | "confirm";
	reason?: string;
}

// Each rule looks at the JavaScript text the model is about to run, never at the page. A selector or label that
// never names what it touches (`#f2`) is not caught: the same limit `classifyCommand` has for shell commands.
const RULES: { reason: string; pattern: RegExp }[] = [
	{ reason: "enters a password", pattern: /type\s*=\s*["']?password|\b(?:password|passwd|passcode)\b|(?:current|new)-password/i },
	{
		reason: "enters a one-time code (OTP / 2FA)",
		pattern: /\botp\b|one[-_\s]?time|verification[-_\s]?(?:code|pin)|security[-_\s]?code|sms[-_\s]?code|\b2fa\b|\bmfa\b|two[-_\s]?factor/i,
	},
	{
		reason: "confirms an order or purchase",
		pattern: /(?:place|confirm|complete|submit)[-_\s]+(?:your[-_\s]+)?(?:order|purchase)|\bbuy[-_\s]now\b|\bpay[-_\s]now\b/i,
	},
];

/** Whether the code the browser tool is about to run needs the owner's approval first. Never denies: the owner decides. */
export function classifyBrowserCode(code: string): BrowserDecision {
	const reasons = RULES.filter((rule) => rule.pattern.test(code)).map((rule) => rule.reason);
	return reasons.length ? { action: "confirm", reason: `The browser code ${reasons.join(" and ")}.` } : { action: "allow" };
}
