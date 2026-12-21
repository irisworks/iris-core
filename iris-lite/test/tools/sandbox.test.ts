import { describe, expect, it, vi } from "vitest";
import { runSandboxCommand, type SandboxContainer, type SandboxProcess, stopSandbox } from "../../src/tools/sandbox";

function fakeContainer(output: string, exitCode = 0) {
	let running = false;
	const start = vi.fn((options: Parameters<SandboxContainer["start"]>[0]) => {
		expect(options).toEqual({
			image: "sandbox-image",
			entrypoint: ["bash", "-lc", "mkdir -p /workspace && exec sleep infinity"],
			enableInternet: false,
			instance: "lite",
		});
		running = true;
	});
	const exec = vi.fn(async (_command: string[], _options: Parameters<SandboxContainer["exec"]>[1]): Promise<SandboxProcess> => ({
		stdout: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(output));
				controller.close();
			},
		}),
		exitCode: Promise.resolve(exitCode),
		kill: vi.fn(),
	}));
	const container: SandboxContainer = {
		get running() {
			return running;
		},
		images: { base: "sandbox-image" },
		start,
		exec,
		destroy: vi.fn(async () => {
			running = false;
		}),
	};
	return { container, start, exec };
}

describe("sandbox command runner", () => {
	it("starts an isolated, network-disabled container and returns combined output", async () => {
		const fake = fakeContainer("hello\n");
		const result = await runSandboxCommand(fake.container, "printf hello");

		expect(fake.start).toHaveBeenCalledOnce();
		expect(fake.exec).toHaveBeenCalledWith(
			["bash", "-lc", "printf hello"],
			expect.objectContaining({ cwd: "/workspace", stderr: "combined", signal: expect.any(AbortSignal) }),
		);
		expect(result).toEqual({ text: "hello\n\nExit code: 0", isError: false });
	});

	it("does not restart an already running container and marks nonzero exits as errors", async () => {
		const fake = fakeContainer("failed", 2);
		await runSandboxCommand(fake.container, "false");
		const result = await runSandboxCommand(fake.container, "false");

		expect(fake.start).toHaveBeenCalledOnce();
		expect(result).toEqual({ text: "failed\n\nExit code: 2", isError: true });
	});

	it("kills a command that exceeds the output cap", async () => {
		const kill = vi.fn();
		const fake = fakeContainer("");
		fake.exec.mockResolvedValue({
			stdout: new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new Uint8Array(32 * 1024 + 1).fill(120));
					controller.close();
				},
			}),
			exitCode: Promise.resolve(137),
			kill,
		});

		const result = await runSandboxCommand(fake.container, "yes");

		expect(kill).toHaveBeenCalledWith(9);
		expect(result.text).toContain("stopped after exactly 32768 bytes (1 lines) were kept");
		expect(result.text).toContain("real total size and line count are unknown");
		expect(result.isError).toBe(true);
	});

	it("reports the real kept line count, not just the byte cap, when output has newlines", async () => {
		const kill = vi.fn();
		const fake = fakeContainer("");
		const bytes = new Uint8Array(32 * 1024 + 1);
		for (let i = 0; i < bytes.length; i++) bytes[i] = i % 100 === 0 ? 10 : 120; // a newline every 100 bytes
		fake.exec.mockResolvedValue({
			stdout: new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(bytes);
					controller.close();
				},
			}),
			exitCode: Promise.resolve(137),
			kill,
		});

		const result = await runSandboxCommand(fake.container, "yes");

		expect(result.text).toContain("stopped after exactly 32768 bytes (329 lines) were kept");
	});

	it("surfaces missing container configuration", async () => {
		await expect(runSandboxCommand(undefined, "pwd")).rejects.toThrow("no container is configured");
	});
});

describe("sandbox idle stop", () => {
	it("destroys a running container and leaves a stopped or missing one alone", async () => {
		const fake = fakeContainer("hi");
		await runSandboxCommand(fake.container, "echo hi");
		expect(fake.container.running).toBe(true);

		await stopSandbox(fake.container);
		expect(fake.container.destroy).toHaveBeenCalledTimes(1);
		expect(fake.container.running).toBe(false);

		await stopSandbox(fake.container);
		await stopSandbox(undefined);
		expect(fake.container.destroy).toHaveBeenCalledTimes(1);
	});
});
