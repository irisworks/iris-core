/**
 * False for a host a user-supplied URL must never point the Worker at: localhost and internal names, a single-label name,
 * and loopback, private, link-local (the cloud metadata address) and other reserved IP literals. `URL` has already turned
 * decimal and hex forms (`http://2130706433`) into dotted form, so only the dotted form is checked.
 * shortcut: no DNS lookup, so a public name that resolves to a private address passes; Cloudflare's edge refuses
 * direct private addresses, and a lookup is not available inside a Worker anyway.
 */
export function isPublicHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/\.$/, "");
	if (!host) return false;
	if (host.startsWith("[")) return isPublicIpv6(host.slice(1, -1));
	const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (octets) return isPublicIpv4(octets.slice(1).map(Number));
	if (!host.includes(".")) return false;
	return !/\.(localhost|local|internal|localdomain|home|lan|corp|intranet)$/.test(host) && host !== "localhost";
}

function isPublicIpv4([a, b]: number[]): boolean {
	if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
	if (a === 169 && b === 254) return false;
	if (a === 172 && b >= 16 && b <= 31) return false;
	if (a === 192 && b === 168) return false;
	if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
	if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
	return true;
}

function isPublicIpv6(address: string): boolean {
	const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address); // URL writes ::ffff:127.0.0.1 as ::ffff:7f00:1
	if (mapped) {
		const high = parseInt(mapped[1], 16);
		const low = parseInt(mapped[2], 16);
		return isPublicIpv4([high >> 8, high & 255, low >> 8, low & 255]);
	}
	if (address === "::" || address === "::1") return false;
	const first = parseInt(address.split(":")[0] || "0", 16);
	return !((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || first === 0); // fc00::/7, fe80::/10, ::/8
}
