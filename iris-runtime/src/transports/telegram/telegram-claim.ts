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
				read: () => (existsSync(filePath) ? readFileSync(filePath, "utf-8") : null),
				write: (json) => writeFileSync(filePath, json),
			},
			(message, detail) => log.logWarning(message, `${filePath}: ${detail}`),
		);
	}
}
