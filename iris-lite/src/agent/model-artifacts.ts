/**
 * Strips a model's own special-token delimiters (`<|start|>`, `<|channel|>`, `<|message|>`, `<|end|>`, ...)
 * from text meant for a person to read (IRIS-324). Seen leaking into a Workers AI reply as raw text - the
 * gpt-oss "Harmony" chat format uses them to separate channels (analysis, commentary, final) inside one
 * completion, and the Workers AI wire (agents' pi-ai provider) passes `delta.content` straight through with
 * no awareness of that format, so a token the model emits as plain content instead of a real stop/role
 * boundary rides along unparsed. This only removes the delimiter tokens themselves, not surrounding
 * channel-name or content text; a full Harmony parser (dropping non-final channels entirely) belongs in the
 * model wire, not here.
 */
export function stripModelArtifacts(text: string): string {
	return text.replace(/<\|[a-z_]+\|>/gi, "");
}
