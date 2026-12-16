import { randomBytes } from "node:crypto";

/** `IRIS_API_TOKEN`: a plain random hex string, the bearer token the deployed Worker checks. */
export function generateApiToken() {
	return randomBytes(32).toString("hex");
}

/** `IRIS_ENCRYPTION_KEY`: base64 of exactly 32 random bytes, as `SecretStore` (M1.6) requires. */
export function generateEncryptionKey() {
	return randomBytes(32).toString("base64");
}
