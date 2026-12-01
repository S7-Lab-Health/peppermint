import { promises as dns } from "dns";
import net from "net";

/**
 * Error thrown when a user-supplied webhook URL fails validation. The message
 * is safe to surface directly to the caller.
 */
export class InvalidWebhookUrlError extends Error {}

// IPv4 ranges that must never be reachable via a webhook: loopback,
// link-local, RFC1918 private space and the "this network" range.
const PRIVATE_IPV4_RANGES: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT shared address space
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
];

function ipv4ToLong(ip: string): number {
  return (
    ip
      .split(".")
      .reduce((acc, octet) => (acc << 8) + (parseInt(octet, 10) & 0xff), 0) >>>
    0
  );
}

function isIpv4InRange(ip: string, range: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToLong(ip) & mask) === (ipv4ToLong(range) & mask);
}

function isPrivateIpv4(ip: string): boolean {
  return PRIVATE_IPV4_RANGES.some(([range, bits]) =>
    isIpv4InRange(ip, range, bits)
  );
}

function isPrivateIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();

  // No legitimate publicly-routable IPv6 address starts with "::". This
  // covers the unspecified address (::), loopback (::1), IPv4-mapped
  // addresses (::ffff:a.b.c.d / their hex-expanded form ::ffff:7f00:1) and
  // the deprecated IPv4-compatible (::a.b.c.d) form in one go, rather than
  // trying to pattern-match every textual representation Node's URL/dns
  // normalization can produce.
  if (normalized.startsWith("::")) {
    return true;
  }

  const firstHextet = parseInt(normalized.split(":")[0] || "0", 16) || 0;

  // fc00::/7 (unique local addresses)
  if ((firstHextet & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (link-local)
  if ((firstHextet & 0xffc0) === 0xfe80) return true;

  return false;
}

function isPrivateAddress(address: string, family: 4 | 6): boolean {
  return family === 4 ? isPrivateIpv4(address) : isPrivateIpv6(address);
}

/**
 * Validates a user-supplied webhook URL to prevent server-side request
 * forgery (SSRF):
 *  - only `https://` URLs are allowed (no http, file, etc.)
 *  - the hostname must not resolve to a private/loopback/link-local address
 *
 * Throws InvalidWebhookUrlError with a message safe to return to the caller.
 * Intended to be called both when a webhook is created/updated and again
 * immediately before the outbound request fires, since a hostname's DNS
 * answer can change between the two (e.g. a webhook stored before this
 * validation existed, or re-pointed afterwards). Note this narrows but does
 * not fully close classic TTL=0 DNS-rebinding attacks: this lookup and the
 * one axios performs at connect time are separate resolutions, so a very
 * short-lived DNS answer could still flip between them. Fully closing that
 * gap requires pinning the resolved address for the actual connection (e.g.
 * a custom https.Agent `lookup`), which is a reasonable follow-up.
 */
export async function validateWebhookUrl(rawUrl: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new InvalidWebhookUrlError("Webhook URL is not a valid URL.");
  }

  if (parsed.protocol !== "https:") {
    throw new InvalidWebhookUrlError("Webhook URL must use https://.");
  }

  // URL.hostname wraps IPv6 literals in brackets (e.g. "[::1]"); net.isIP
  // and the range checks below expect the bare address.
  const hostname = parsed.hostname;
  const bareHostname =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  const ipFamily = net.isIP(bareHostname);

  if (ipFamily) {
    if (isPrivateAddress(bareHostname, ipFamily as 4 | 6)) {
      throw new InvalidWebhookUrlError(
        "Webhook URL must not point to a private or internal address."
      );
    }
    return;
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new InvalidWebhookUrlError(
      "Webhook URL hostname could not be resolved."
    );
  }

  if (addresses.length === 0) {
    throw new InvalidWebhookUrlError(
      "Webhook URL hostname could not be resolved."
    );
  }

  for (const { address, family } of addresses) {
    if (isPrivateAddress(address, family as 4 | 6)) {
      throw new InvalidWebhookUrlError(
        "Webhook URL must not point to a private or internal address."
      );
    }
  }
}
