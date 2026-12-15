/** One Telegram Bot API call. Throws with Telegram's own description (never the URL, which holds the bot token). */
export async function callTelegram<T>(botToken: string, method: string, body: object = {}): Promise<T> {
	const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const json = (await response.json().catch(() => undefined)) as { ok?: boolean; result?: T; description?: string } | undefined;
	if (!json?.ok) throw new Error(`Telegram ${method} failed: ${json?.description ?? response.status}`);
	return json.result as T;
}
