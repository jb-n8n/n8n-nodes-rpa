// IP address forms shared by the settings (trusted proxies) and the listeners (client addresses). No dependencies.
import { isIP } from 'node:net';

/**
 * The eight 16-bit groups of an IPv6 address (a zone after "%" dropped, a trailing IPv4 part converted), or undefined
 * when the text is not an IPv6 address.
 * @returns {number[] | undefined}
 */
export function ipv6Groups(ip) {
  if (typeof ip !== 'string') return undefined;
  let text = ip.toLowerCase().replace(/%.*$/, '');
  if (isIP(text) !== 6) return undefined;
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4[1].split('.').map(Number);
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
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

/** An address without the IPv4-mapped IPv6 form, lowercase, or undefined when it is not an IP address. */
export function normalizeIp(text) {
  if (typeof text !== 'string') return undefined;
  const t = text.trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(t);
  if (mapped && isIP(mapped[1]) === 4) return mapped[1];
  return isIP(t) ? t.toLowerCase() : undefined;
}
