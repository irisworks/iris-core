import qrcodeTerminal from "qrcode-terminal";

/** `POST /telegram/claim` on the deployed Worker itself (not Cloudflare's API) - returns `{ link }`. */
export async function claimBot(workerUrl, apiToken, fetchImpl = fetch) {
	const response = await fetchImpl(`${workerUrl}/telegram/claim`, {
		method: "POST",
		headers: { Authorization: `Bearer ${apiToken}` },
	});
	const body = await response.json();
	if (!response.ok) throw new Error(body.error?.message ?? `telegram claim failed (${response.status})`);
	return body;
}

/** `GET /setup/status` on the deployed Worker. */
export async function getSetupStatus(workerUrl, apiToken, fetchImpl = fetch) {
	const response = await fetchImpl(`${workerUrl}/setup/status`, { headers: { Authorization: `Bearer ${apiToken}` } });
	const body = await response.json();
	if (!response.ok) throw new Error(body.error?.message ?? `setup status failed (${response.status})`);
	return body;
}

/** Polls GET /setup/status until `telegram.owner` is "claimed", or `timeoutMs` passes. */
export async function pollUntilClaimed(
	workerUrl,
	apiToken,
	{ intervalMs = 2000, timeoutMs = 120_000, fetchImpl = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {},
) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const status = await getSetupStatus(workerUrl, apiToken, fetchImpl);
		if (status.telegram.owner === "claimed") return status;
		if (Date.now() >= deadline) throw new Error("timed out waiting for the bot to be claimed");
		await sleep(intervalMs);
	}
}

/** Prints `link` as a scannable terminal QR code (same library and version bootstrap.sh already uses for this). */
export function printClaimQr(link, log) {
	return new Promise((resolve) => {
		qrcodeTerminal.generate(link, { small: true }, (qr) => {
			for (const line of qr.split("\n")) log(line);
			resolve();
		});
	});
}
