/**
 * Telegram helpers with no I/O: the Bot API message types, the prompt profile,
 * Markdown to Telegram HTML conversion, chunking and reply context. No `fs`,
 * `chalk` or Pi imports, so Iris Lite can use it through
 * `@irisworks/iris-runtime/telegram-format`. telegram.ts imports from here.
 */

import { byId, registerPromptProfile, type ChannelInfo, type TransportPromptProfile, type UserInfo } from "../../transport/types.js";

export const TG_MAX_CHARS = 4096;

// ============================================================================
// Telegram API types
// ============================================================================

export interface TgChat {
	id: number;
	type: string;
	title?: string;
	username?: string;
	first_name?: string;
}

export interface TgUser {
	id: number;
	is_bot?: boolean;
	username?: string;
	first_name?: string;
	last_name?: string;
}

export interface TgDocument {
	file_id: string;
	file_name?: string;
	mime_type?: string;
}

export interface TgPhotoSize {
	file_id: string;
	width: number;
	height: number;
}

export interface TgAudio {
	file_id: string;
	file_name?: string;
	mime_type?: string;
}

export interface TgVoice {
	file_id: string;
	mime_type?: string;
}

export interface TgVideo {
	file_id: string;
	file_name?: string;
	mime_type?: string;
}

export interface TgMessage {
	message_id: number;
	date: number;
	chat: TgChat;
	from?: TgUser;
	message_thread_id?: number;
	text?: string;
	caption?: string;
	document?: TgDocument;
	photo?: TgPhotoSize[];
	audio?: TgAudio;
	voice?: TgVoice;
	video?: TgVideo;
	// Telegram nests at most one level deep — a reply's own reply_to_message is omitted
	// from the payload — so this doesn't need to be recursive.
	reply_to_message?: Omit<TgMessage, "reply_to_message">;
}

export interface TgUpdate {
	update_id: number;
	message?: TgMessage;
}

// ============================================================================
// Prompt profile
// ============================================================================

// Formatting guidance mirrors toTelegramHtml() below: **bold**, _italic_, and
// backtick code are converted to HTML (parse_mode: "HTML"). Single *asterisks*
// are NOT converted and render literally. [markdown](links) are converted only
// when the URL is http(s) — anything else (e.g. a bare filename, since files
// sent via the attach tool arrive separately) is reduced to just the label text
// so stray bracket/paren syntax never leaks into the message.
export const telegramPromptProfile: TransportPromptProfile = {
	transportId: "telegram",
	identityLine: "You are Iris, a Telegram-connected orchestrator for specialized sub-agents.",
	formattingSection: `## Telegram Formatting (Markdown subset, converted to HTML)
Bold: **text**, Italic: _text_, Code: \`code\`, Block: \`\`\`code\`\`\`
Do NOT use single *asterisks* for bold. Write URLs plainly rather than as [markdown](links) —
and never wrap an attached file's name in link syntax, since attachments are sent separately.`,
	directorySection: (channels: ChannelInfo[], _users: UserInfo[]) => {
		// Sort by id — see the matching comment in slack.ts's directorySection.
		const sortedChannels = [...channels].sort(byId);
		const chatMappings =
			sortedChannels.length > 0 ? sortedChannels.map((c) => `${c.id}\t${c.name}`).join("\n") : "(no chats loaded)";
		return `## Telegram Chats
${chatMappings}

When mentioning users, use @username format.`;
	},
	silentNote: "This deletes the status message and posts nothing to Telegram.",
	attachNote: "Share files to Telegram",
	attachmentsTagName: "telegram_attachments",
	maxMessageChars: 30000,
};

registerPromptProfile(telegramPromptProfile);

// ============================================================================
// Markdown → Telegram HTML
// ============================================================================

function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Sentinel for parked code spans. Stripped from the input first, so it can't be
// forged by the message itself; carries no character the markup passes match on.
const CODE_MARK = "@@ICODE";
const CODE_RE = /@@ICODE(\d+)@@/g;

export function toTelegramHtml(text: string): string {
	// Escape the whole message up front so any HTML-sensitive characters in
	// arbitrary text (e.g. bridge/agent output like `<server-ip>`) can't be
	// interpreted as markup by Telegram's parse_mode: "HTML". Everything below
	// operates on already-escaped text and only wraps markup around it, so none
	// of the extracted fragments need escaping again.
	text = escapeHtml(text.replace(CODE_RE, ""));
	// Code spans convert first and are parked behind placeholders so the
	// emphasis/link passes below can't reach inside them: an inline code span
	// within a fenced block would otherwise nest a second <code> element (which
	// Telegram rejects outright, leaving the reply stuck on its placeholder),
	// and code like `char *_x_` would grow a stray <i>.
	const spans: string[] = [];
	const park = (html: string) => `${CODE_MARK}${spans.push(html) - 1}@@`;
	// Fenced code blocks: ```lang\ncode\n``` -> <pre><code>code</code></pre>
	text = text.replace(/```[\w]*\n?([\s\S]*?)```/g, (_, code: string) => park(`<pre><code>${code.trim()}</code></pre>`));
	// Inline code: `code` -> <code>code</code>
	text = text.replace(/`([^`\n]+)`/g, (_, code: string) => park(`<code>${code}</code>`));
	// A Markdown backslash escape (`\<`, `\*`, `\_`, `\&`, `` \` ``, `\\`) means the plain
	// character, not markup (CommonMark's backslash-escape rule) - a model sometimes writes
	// `\<`/`\>` this way, and the user would otherwise see the backslash. Parked (like a code
	// span, not just string-replaced) so the emphasis/link passes below can't reach it: a plain
	// string replace here would turn an escaped `\_not italic\_` into a bare `_not italic_` that
	// the italic pass below would then wrap in `<i>` anyway (a single marker has no "both sides
	// escaped" shape for a regex to notice, unlike **bold**'s pair). Parking removes the
	// character from the stream entirely until everything else has had its one chance to match
	// real, unescaped markup and missed these. Deliberately scoped to the punctuation this
	// formatter's own escaping/markup cares about, not CommonMark's full escapable set:
	// brackets/parens are left alone so an escaped `\[text\]\(url\)` can't have its brackets
	// reappear and be misread as link syntax. Must run after code-span parking above (so code
	// content like a literal `\n` or `\d` in an example is never touched) and before the
	// link/bold/italic passes below (so a genuinely unescaped `**bold**` elsewhere keeps working).
	text = text.replace(/\\(&lt;|&gt;|&amp;|[*_`\\])/g, (_, char: string) => park(char));
	// Links: [text](url) -> real anchor for http(s) URLs; otherwise the model is
	// usually referencing a file sent separately via the attach tool, so drop the
	// bracket syntax rather than leave it showing literally.
	text = text.replace(/\[([^\]\n]+)\]\((\S+)\)/g, (_, label: string, url: string) =>
		/^https?:\/\//i.test(url) ? `<a href="${url.replace(/"/g, "&quot;")}">${label}</a>` : label,
	);
	// Bold: **text**
	text = text.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
	// Italic: _text_ (word boundaries to avoid matching underscores in identifiers)
	text = text.replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, "<i>$1</i>");
	return text.replace(CODE_RE, (_, i: string) => spans[Number(i)]);
}

// ============================================================================
// Chunk splitting
// ============================================================================

// Splits the *source* text rather than the rendered HTML. Cutting HTML at a
// fixed offset can land inside an entity (`&amp;`) or between <b> and </b>, and
// Telegram answers that with "can't find end tag", losing the whole chunk.
// Each unit below is converted on its own, so every chunk is self-contained,
// balanced HTML measured after escaping rather than before it.
export function toTelegramHtmlChunks(text: string, maxChars = TG_MAX_CHARS, maxChunks = Infinity): string[] {
	const fits = (s: string) => toTelegramHtml(s).length <= maxChars;
	if (fits(text)) return [toTelegramHtml(text)];

	const chunks: string[] = [];
	let cur = "";
	const flush = () => {
		const src = cur.trim();
		if (src) chunks.push(toTelegramHtml(src));
		cur = "";
	};
	for (const unit of splitUnits(text)) {
		if (chunks.length >= maxChunks) return chunks;
		if (fits(cur + unit)) {
			cur += unit;
			continue;
		}
		flush();
		if (fits(unit)) {
			cur = unit;
			continue;
		}
		for (const piece of hardSplit(unit, fits)) chunks.push(toTelegramHtml(piece));
	}
	flush();
	return chunks.length > 0 ? chunks : [toTelegramHtml(text)];
}

// One unit per fenced code block, otherwise one per line (newline retained), so
// a chunk boundary never falls inside a fence or mid-line.
function splitUnits(text: string): string[] {
	const units: string[] = [];
	const pushLines = (s: string) => {
		for (const line of s.split(/(?<=\n)/)) if (line) units.push(line);
	};
	// A fence runs from an opening ``` to the next ``` plus one optional newline.
	// (A regex for this, with an info-string prefix, was quadratic on long input.)
	let last = 0;
	let open = text.indexOf("```");
	while (open !== -1) {
		const close = text.indexOf("```", open + 3);
		if (close === -1) break; // no closing fence: the rest is plain lines
		let end = close + 3;
		if (text[end] === "\n") end++;
		pushLines(text.slice(last, open));
		units.push(text.slice(open, end));
		last = end;
		open = text.indexOf("```", end);
	}
	pushLines(text.slice(last));
	return units;
}

// Splits a whole fenced unit ("```lang\nbody```" with an optional trailing newline)
// into its info string and body, or undefined when `unit` is not one. The closing
// fence can only be the final ``` or ```\n, so no search is needed.
function parseFence(unit: string): { lang: string; body: string } | undefined {
	if (!unit.startsWith("```")) return undefined;
	const end = unit.endsWith("```\n") ? unit.length - 4 : unit.endsWith("```") ? unit.length - 3 : -1;
	if (end < 3) return undefined;
	let a = 3;
	while (a < end && /\w/.test(unit[a])) a++;
	const lang = unit.slice(3, a);
	if (unit[a] === "\n") a++;
	return a <= end ? { lang, body: unit.slice(a, end) } : undefined;
}

// A single unit that doesn't fit on its own. A fenced block is re-fenced around
// each piece so neither half degrades into literal backticks.
function hardSplit(unit: string, fits: (s: string) => boolean): string[] {
	const fence = parseFence(unit);
	if (fence) {
		const wrap = (body: string) => `\`\`\`${fence.lang}\n${body}\n\`\`\``;
		return charSplit(fence.body, (s) => fits(wrap(s))).map(wrap);
	}
	return charSplit(unit, fits);
}

function charSplit(text: string, fits: (s: string) => boolean): string[] {
	const pieces: string[] = [];
	let rest = text;
	while (rest.length > 0) {
		if (fits(rest)) {
			pieces.push(rest);
			break;
		}
		// Longest prefix that still fits once converted.
		let lo = 1;
		let hi = rest.length;
		while (lo < hi) {
			const mid = Math.ceil((lo + hi) / 2);
			if (fits(rest.slice(0, mid))) lo = mid;
			else hi = mid - 1;
		}
		let cut = lo;
		const nl = rest.lastIndexOf("\n", cut);
		if (nl > cut / 2) cut = nl + 1;
		// Markup wrapping means output length isn't strictly monotone in the
		// prefix length, so confirm the cut rather than trust the search.
		while (cut > 1 && !fits(rest.slice(0, cut))) cut--;
		pieces.push(rest.slice(0, cut));
		rest = rest.slice(cut);
	}
	return pieces;
}

// Describes what kind of content a reply-to message carried, for when it has no
// text/caption of its own (e.g. a bare photo) so Iris still knows a reply pointed
// at *something* rather than seeing the reply text with no context at all.
export function describeReplyTarget(msg: TgMessage["reply_to_message"]): string | null {
	if (!msg) return null;
	const content = (msg.text ?? msg.caption ?? "").trim();
	if (content) return content;
	if (msg.photo) return "[a photo]";
	if (msg.document) return `[a file: ${msg.document.file_name ?? "document"}]`;
	if (msg.audio) return "[an audio file]";
	if (msg.voice) return "[a voice message]";
	if (msg.video) return "[a video]";
	return null;
}

// Prepends the referenced message's content so Iris sees the full exchange
// rather than just the reply text on its own (#157).
export function withReplyContext(text: string, replyTo: TgMessage["reply_to_message"]): string {
	const quoted = describeReplyTarget(replyTo);
	if (!quoted) return text;
	const who = replyTo?.from?.username ? `@${replyTo.from.username}` : replyTo?.from?.first_name || "the earlier message";
	return `[Replying to ${who}: "${quoted}"]\n${text}`;
}
