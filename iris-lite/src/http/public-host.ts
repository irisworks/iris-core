/**
 * False for a host a user-supplied URL must never point the Worker at: localhost and internal names, a single-label name,
 * and loopback, private, link-local (the cloud metadata address), documentation and other reserved IP literals. `URL` has
 * already turned decimal and hex forms (`http://2130706433`) into dotted form, so only the dotted form is checked.
 * shortcut: no DNS lookup, so a public name that resolves to a private address (a wildcard like 127.0.0.1.nip.io) passes;
 * a lookup is not available inside a Worker, and Cloudflare's edge refuses direct private addresses. `.test` is not on the
 * name list, because this repo's own tests use it.
 */
export function isPublicHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/\.$/, "");
	if (!host) return false;
	if (host.startsWith("[")) return isPublicIpv6(host.slice(1, -1));
	const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (octets) return isPublicIpv4(octets.slice(1).map(Number));
	if (!host.includes(".")) return false;
	return !/\.(localhost|local|internal|localdomain|home|lan|corp|intranet|invalid|example|svc)$/.test(host);
}

function isPublicIpv4([a, b, c]: number[]): boolean {
	if (a === 0 || a === 10 || a === 127 || a >= 224) return false; // this-network, private, loopback, multicast and reserved
	if (a === 169 && b === 254) return false;
	if (a === 172 && b >= 16 && b <= 31) return false;
	if (a === 192 && b === 168) return false;
	if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
	if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
	if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF protocol assignments, documentation
	if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay
	if ((a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return false; // documentation
	return true;
}

/** Only global unicast (2000::/3) is accepted: that leaves out loopback, unique-local, link-local, multicast and IPv4-mapped or NAT64 forms, which can carry a private IPv4 address. */
function isPublicIpv6(address: string): boolean {
	const [first, second] = address.split(":").map((part) => parseInt(part || "0", 16));
	if ((first & 0xe000) !== 0x2000) return false;
	if (first === 0x2002) return false; // 6to4
	if (first === 0x2001 && (second === 0 || second === 0x0db8)) return false; // Teredo, documentation
	return true;
}
