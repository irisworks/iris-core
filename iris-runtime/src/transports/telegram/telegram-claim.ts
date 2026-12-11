import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import * as log from "../../engine/log.js";
import { TelegramClaimCore } from "./claim-core.js";

// File-backed claim manager used by core: meta/telegram-owner.json under the
// working dir. The state machine itself lives in claim-core.ts.
export class TelegramClaimManager extends TelegramClaimCore {
	constructor(workingDir: string) {
		const metaDir = join(workingDir, "meta");
		if (!existsSync(metaDir)) mkdirSync(metaDir, { recursive: true });
		const filePath = join(metaDir, "telegram-owner.json");
		super(
			{
				read: () => {
					try {
						return readFileSync(filePath, "utf-8");
					} catch (err) {
						if ((err as NodeJS.ErrnoException).code === "ENOENT") return null; // not claimed yet
						throw err; // other read errors are reported by the claim core as a warning
					}
				},
				write: (json) => writeFileSync(filePath, json),
			},
			(message, detail) => log.logWarning(message, `${filePath}: ${detail}`),
		);
	}
}
