const COMMAND_TIMEOUT_MS = 30_000;
export const MAX_OUTPUT_BYTES = 32 * 1024;

export interface SandboxProcess {
	stdout: ReadableStream<Uint8Array> | null;
	exitCode: Promise<number>;
	kill(signal?: number): void;
}

export interface SandboxContainer {
	readonly running: boolean;
	readonly images: Record<string, string>;
	destroy(error?: unknown): Promise<void>;
	start(options: { image: string; entrypoint: string[]; enableInternet: false; instance: "lite" }): void;
	exec(command: string[], options: { cwd: string; signal: AbortSignal; stderr: "combined" }): Promise<SandboxProcess>;
}

/** A running container is billed until it is stopped, so each command pushes an idle stop this far out. */
export const SANDBOX_IDLE_MS = 10 * 60 * 1000;

/** Stops the container if one is running. Safe to call when it never started. */
export async function stopSandbox(container: SandboxContainer | undefined): Promise<void> {
	if (container?.running) await container.destroy();
}

export async function runSandboxCommand(container: SandboxContainer | undefined, command: string): Promise<{ text: string; isError: boolean }> {
	if (!container) throw new Error("The sandbox is enabled but no container is configured for this conversation.");

	if (!container.running) {
		const image = container.images.base;
		if (!image) throw new Error("The sandbox container image is not configured.");
		container.start({
			image,
			entrypoint: ["bash", "-lc", "mkdir -p /workspace && exec sleep infinity"],
			enableInternet: false,
			instance: "lite",
		});
	}

	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), COMMAND_TIMEOUT_MS);
	try {
		const process = await container.exec(["bash", "-lc", command], {
			cwd: "/workspace",
			signal: controller.signal,
			stderr: "combined",
		});
		const reader = process.stdout?.getReader();
		const chunks: Uint8Array[] = [];
		let size = 0;
		let truncated = false;
		if (reader) {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (truncated) continue;
				const remaining = MAX_OUTPUT_BYTES - size;
				if (value.byteLength > remaining) {
					chunks.push(value.slice(0, remaining));
					size += remaining;
					truncated = true;
					process.kill(9);
					continue;
				}
				chunks.push(value);
				size += value.byteLength;
			}
		}

		const bytes = new Uint8Array(size);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.byteLength;
		}
		const exitCode = await process.exitCode;
		const output = new TextDecoder().decode(bytes).trimEnd() || "(no output)";
		// Kept here are the only true counts: what actually reached this result. The command was
		// killed the instant it went over MAX_OUTPUT_BYTES, so the output it would have produced
		// past that point - its real total size, total line count - was never read and is not
		// knowable from here. Said so explicitly, next to the one number that is true, because a
		// model handed only the cap has twice invented a precise-sounding total instead (IRIS-338).
		const keptLines = truncated ? output.split("\n").length : undefined;
		const notes = [
			`Exit code: ${exitCode}`,
			...(controller.signal.aborted ? [`Command timed out after ${COMMAND_TIMEOUT_MS / 1000} seconds.`] : []),
			...(truncated
				? [
						`Output truncated: the command was stopped after exactly ${MAX_OUTPUT_BYTES} bytes ` +
							`(${keptLines} lines) were kept. Its total output past that point was never read - ` +
							`its real total size and line count are unknown. Do not state or estimate them; say ` +
							`they are unknown if asked.`,
					]
				: []),
		];
		return { text: `${output}\n\n${notes.join(" ")}`, isError: exitCode !== 0 || controller.signal.aborted };
	} catch (error) {
		if (controller.signal.aborted) {
			return { text: `Command timed out after ${COMMAND_TIMEOUT_MS / 1000} seconds.`, isError: true };
		}
		throw error;
	} finally {
		clearTimeout(timeout);
	}
}
