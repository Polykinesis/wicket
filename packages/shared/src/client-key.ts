import { base64UrlEncode, utf8 } from "./encoding.ts";

/**
 * Who a request came from, for counting usage and nothing else.
 *
 * The input is `cf-connecting-ip`, which Cloudflare sets and a visitor cannot
 * forge. The address itself is never stored: counters are keyed on an HMAC of
 * it, so a dump of the counters says how many callers there were and not who.
 * Keyed rather than a plain hash because the IPv4 space is small enough to
 * hash in full and look up.
 */

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * The network one caller controls.
 *
 * An IPv4 address counts as itself. An IPv6 address counts as its /64, because
 * a single connection is normally handed at least that much and could otherwise
 * present a fresh address for every request. Null when the value is not an IP.
 */
export function clientNetwork(ip: string): string | null {
  const value = ip.trim().toLowerCase();
  if (IPV4.test(value)) {
    return value;
  }
  const groups = ipv6Groups(value);
  if (!groups) {
    return null;
  }
  // ::ffff:a.b.c.d is an IPv4 caller in IPv6 spelling. Without this every IPv4
  // address written that way would share the one /64 they all sit in.
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return [groups[6] ?? 0, groups[7] ?? 0].flatMap((g) => [g >> 8, g & 0xff]).join(".");
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}::/64`;
}

/** The URL parser canonicalises every IPv6 spelling, leaving only `::` to expand. */
function ipv6Groups(value: string): number[] | null {
  if (!/^[0-9a-f:.]+$/.test(value) || !value.includes(":")) {
    return null;
  }
  let host: string;
  try {
    host = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const [head = "", tail] = host.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const gap = new Array<string>(8 - left.length - right.length).fill("0");
  return [...left, ...gap, ...right].map((group) => Number.parseInt(group, 16));
}

/**
 * Callers whose address is missing or unreadable share this one key, so they
 * share one allowance. The alternative, exempting them, would make an absent
 * header the way round the limit.
 */
export const UNKNOWN_CLIENT = "unknown";

export async function clientKey(ip: string | null | undefined, secret: string): Promise<string> {
  const network = ip ? clientNetwork(ip) : null;
  if (!network) {
    return UNKNOWN_CLIENT;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    utf8(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  // The prefix keeps this use of the secret separate from the visitor token
  // signatures made with it.
  const digest = await crypto.subtle.sign("HMAC", key, utf8(`client-network:${network}`));
  return base64UrlEncode(new Uint8Array(digest).slice(0, 16));
}
