// TelegramClaimCore (IRIS-224): the claim state machine now sits behind a tiny
// storage interface so Iris Lite can back it with a Durable Object row. The
// file-backed TelegramClaimManager must keep core's behaviour and file location.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TelegramClaimCore } from "../dist/transports/telegram/claim-core.js";
import { TelegramClaimManager } from "../dist/transports/telegram/telegram-claim.js";

function memoryStorage(initial = null) {
	let json = initial;
	return { read: () => json, write: (next) => (json = next), peek: () => json };
}

test("claim core: token is 64 hex chars and claims once", () => {
	const claim = new TelegramClaimCore(memoryStorage());
	const token = claim.generateToken();
	assert.match(token, /^[0-9a-f]{64}$/);
	assert.equal(claim.tryClaimWith(42, "wrong"), "invalid");
	assert.equal(claim.tryClaimWith(42, token), "claimed");
	assert.equal(claim.isOwner(42), true);
	assert.equal(claim.isOwner(43), false);
	assert.equal(claim.tryClaimWith(43, token), "invalid", "a token is single use");
});

test("claim core: an expired token is refused and cleared", () => {
	const store = memoryStorage();
	const claim = new TelegramClaimCore(store);
	const token = claim.generateToken();
	const state = JSON.parse(store.peek());
	state.tokenExpiresAt = new Date(Date.now() - 1000).toISOString();
	const reloaded = new TelegramClaimCore(memoryStorage(JSON.stringify(state)));
	assert.equal(reloaded.tryClaimWith(1, token), "expired");
	assert.equal(reloaded.getActivePendingToken(), null);
});

test("claim core: state survives a reload from storage", () => {
	const store = memoryStorage();
	const first = new TelegramClaimCore(store);
	first.syncBotIdentity(7);
	first.tryClaimWith(99, first.generateToken());
	const second = new TelegramClaimCore(store);
	assert.equal(second.isOwner(99), true);
	assert.equal(second.getOwnerId(), 99);
});

test("claim core: a different bot id clears the claim", () => {
	const claim = new TelegramClaimCore(memoryStorage());
	claim.syncBotIdentity(1);
	claim.tryClaimWith(5, claim.generateToken());
	assert.equal(claim.syncBotIdentity(2), true);
	assert.equal(claim.isClaimed(), false);
});

test("claim core: unparseable state starts unclaimed and warns", () => {
	const warnings = [];
	const claim = new TelegramClaimCore(memoryStorage("{not json"), (m, d) => warnings.push([m, d]));
	assert.equal(claim.isClaimed(), false);
	assert.equal(warnings.length, 1);
});

test("claim core: a storage that throws on read starts unclaimed and warns (no crash)", () => {
	const warnings = [];
	const storage = { read: () => { throw new Error("EACCES"); }, write: () => {} };
	const claim = new TelegramClaimCore(storage, (m, d) => warnings.push([m, d]));
	assert.equal(claim.isClaimed(), false);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0][1], /EACCES/);
});

test("TelegramClaimManager still persists to meta/telegram-owner.json", () => {
	const dir = mkdtempSync(join(tmpdir(), "iris-claim-test-"));
	const claim = new TelegramClaimManager(dir);
	claim.tryClaimWith(11, claim.generateToken());
	const saved = JSON.parse(readFileSync(join(dir, "meta", "telegram-owner.json"), "utf-8"));
	assert.equal(saved.claimed, true);
	assert.equal(saved.chatId, 11);
	assert.equal(new TelegramClaimManager(dir).isOwner(11), true);
});

test("TelegramClaimManager: an unreadable claim file starts unclaimed instead of throwing", () => {
	const dir = mkdtempSync(join(tmpdir(), "iris-claim-test-"));
	mkdirSync(join(dir, "meta", "telegram-owner.json"), { recursive: true }); // reading it fails with EISDIR
	const claim = new TelegramClaimManager(dir);
	assert.equal(claim.isClaimed(), false);
});
