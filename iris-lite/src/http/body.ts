/** The body, or `null` once it passes `cap` bytes. Counts as it reads, so a chunked body with no Content-Length is stopped early too. */
export async function readCapped(request: Request, cap: number): Promise<Uint8Array | null> {
	if (!request.body) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = request.body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > cap) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) (bytes.set(chunk, offset), (offset += chunk.length));
	return bytes;
}
