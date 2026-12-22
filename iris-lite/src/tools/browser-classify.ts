export interface BrowserDecision {
	action: "allow" | "confirm";
	reason?: string;
	/** The code around each match, so a prompt can show what triggered it even when the code is too long to show whole. */
	snippets?: string[];
}

const SNIPPET_RADIUS = 80;

// Each rule looks at the JavaScript text the model is about to run, never at the page. A selector or label that
// never names what it touches (`#f2`) is not caught: the same limit `classifyCommand` has for shell commands.
const RULES: { reason: string; pattern: RegExp }[] = [
	{ reason: "enters a password", pattern: /type\s*=\s*["']?password|\b(?:password|passwd|passcode)\b|(?:current|new)-password/i },
	{
		reason: "enters a one-time code (OTP / 2FA)",
		pattern: /\botp\b|one[-_\s]?time[-_\s]?(?:code|password|pin|passcode|otp)|verification[-_\s]?(?:code|pin)|security[-_\s]?code|sms[-_\s]?code|\b2fa\b|\bmfa\b|two[-_\s]?factor/i,
	},
	{
		reason: "confirms an order or purchase",
		pattern: /(?:place|confirm|complete|submit)[-_\s]+(?:your[-_\s]+)?(?:order|purchase)|\bbuy[-_\s]now\b|\bpay[-_\s]now\b/i,
	},
];

/** Whether the code the browser tool is about to run needs the owner's approval first. Never denies: the owner decides. */
export function classifyBrowserCode(code: string): BrowserDecision {
	const hits = RULES.map((rule) => ({ rule, match: rule.pattern.exec(code) })).filter((hit) => hit.match);
	if (!hits.length) return { action: "allow" };
	const snippets = hits.map(({ match }) => code.slice(Math.max(0, match!.index - SNIPPET_RADIUS), match!.index + match![0].length + SNIPPET_RADIUS));
	return { action: "confirm", reason: `The browser code ${hits.map((hit) => hit.rule.reason).join(" and ")}.`, snippets };
}
