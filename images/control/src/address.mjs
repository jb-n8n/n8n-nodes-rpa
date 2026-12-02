// IP address forms shared by the settings (trusted proxies) and the listeners (client addresses). No dependencies.
import { isIP } from 'node:net';

/**
 * The eight 16-bit groups of an IPv6 address (a zone after "%" dropped, a trailing IPv4 part converted), or undefined
 * when the text is not an IPv6 address.
 * @returns {number[] | undefined}
 */
export function ipv6Groups(ip) {
  if (typeof ip !== 'string') return undefined;
  // String operations only (no regular expression), on text that may come from a request header.
  let text = ip.toLowerCase();
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  if (isIP(text) !== 6) return undefined;
  const lastColon = text.lastIndexOf(':');
  const tailPart = text.slice(lastColon + 1);
  if (tailPart.includes('.')) {
    // A valid IPv6 address (checked above) ending in an IPv4 part: four decimal numbers.
    const [a, b, c, d] = tailPart.split('.').map(Number);
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const headParts = head === '' ? [] : head.split(':');
  const tailParts = tail === undefined || tail === '' ? [] : tail.split(':');
  const parts = tail === undefined ? headParts : [...headParts, ...Array(8 - headParts.length - tailParts.length).fill('0'), ...tailParts];
  return parts.map((h) => parseInt(h, 16));
}

/** Whether an IPv6 address is in ::ffff:0:0/96, the IPv4-mapped form. */
export function isIpv4Mapped(ip) {
  const g = ipv6Groups(ip);
  return g !== undefined && g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff;
}

/**
 * An address as the limits count it: an IPv4-mapped IPv6 address in any spelling ("::ffff:10.1.1.1", "::ffff:a01:101",
 * "0:0:0:0:0:ffff:10.1.1.1") as its IPv4 address, anything else lowercase; undefined when it is not an IP address.
 */
export function normalizeIp(text) {
  if (typeof text !== 'string') return undefined;
  const t = text.trim();
  const kind = isIP(t);
  if (kind === 0) return undefined;
  if (kind === 6 && isIpv4Mapped(t)) {
    const g = ipv6Groups(t);
    return [g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff].join('.');
  }
  return t.toLowerCase();
}
