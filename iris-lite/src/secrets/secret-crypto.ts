// WebCrypto AES-GCM over IRIS_ENCRYPTION_KEY. No passphrase KDF in v1: the
// key must already be 32 random bytes, base64-encoded.
import { Buffer } from "node:buffer";

export const SECRET_NAME_RE = /^[A-Za-z0-9_-]{1,128}$/;

const IV_BYTES = 12;

/** Imports IRIS_ENCRYPTION_KEY once. Throws a clear error for anything that isn't exactly 32 bytes once decoded. */
export async function importKey(base64Key: string): Promise<CryptoKey> {
	const raw = Buffer.from(base64Key, "base64");
	if (raw.length !== 32) {
		throw new Error(`IRIS_ENCRYPTION_KEY must be a base64 string of 32 random bytes, got ${raw.length} bytes`);
	}
	return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** A fresh random IV per write. The secret's name is additional authenticated data, so a ciphertext cannot be moved to another name. */
export async function encrypt(key: CryptoKey, name: string, plaintext: string): Promise<{ iv: string; ciphertext: string }> {
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
	const ciphertext = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(name) },
		key,
		new TextEncoder().encode(plaintext),
	);
	return { iv: Buffer.from(iv).toString("base64"), ciphertext: Buffer.from(ciphertext).toString("base64") };
}

/** `undefined` on a wrong key or a tampered ciphertext - never throws. A bad decrypt must fail closed and quietly. */
export async function decrypt(key: CryptoKey, name: string, iv: string, ciphertext: string): Promise<string | undefined> {
	try {
		const plaintext = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: Buffer.from(iv, "base64"), additionalData: new TextEncoder().encode(name) },
			key,
			Buffer.from(ciphertext, "base64"),
		);
		return new TextDecoder().decode(plaintext);
	} catch {
		return undefined;
	}
}
