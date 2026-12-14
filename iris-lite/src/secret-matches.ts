// Mirrors iris-runtime's secretMatches (src/engine/api-helpers.ts) rather
// than importing @irisworks/iris-runtime as a dependency: that package's
// own dependencies include @earendil-works/pi-coding-agent, which drags in
// several critically vulnerable, Node-only transitive packages (cross-spawn,
// undici, ws) that npm installs regardless of which subpath is imported.
// Not worth it for one ~15-line helper. Pads both sides to a fixed-size
// buffer so timingSafeEqual gets equal-length inputs without hashing the
// secret - a bare SHA-256 of password-shaped data trips password-hashing-
// strength scanners, and hashing buys nothing here since neither value is
// ever persisted or indexed.
import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";

export function secretMatches(presented: string, expected: string): boolean {
	const presentedBuf = Buffer.from(presented, "utf8");
	const expectedBuf = Buffer.from(expected, "utf8");
	const size = Math.max(presentedBuf.length, expectedBuf.length, 32);
	const a = Buffer.alloc(size);
	const b = Buffer.alloc(size);
	presentedBuf.copy(a);
	expectedBuf.copy(b);
	return timingSafeEqual(a, b) && presentedBuf.length === expectedBuf.length;
}
