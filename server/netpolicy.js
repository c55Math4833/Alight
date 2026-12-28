// Where Flash sockets may go, for both paths out (sockets.js for Ruffle, socks.js for the
// native Flash browser). Whatever the allowlist or the auto-allow setting says:
//   - never a non-public address: loopback (alight, x11vnc), private LANs, the Tailscale
//     range (the user's own devices), link-local (metadata endpoints), multicast;
//   - never a mail port, so a hostile SWF cannot send spam from this server's address.
import dns from 'node:dns/promises';
import net from 'node:net';

export const BLOCKED_PORTS = new Set([25, 465, 587]);

const V4_BLOCKED = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT, used by Tailscale
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3], // multicast and reserved, up to 255.255.255.255
];

const v4num = (ip) => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0);

export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const n = v4num(ip);
    return V4_BLOCKED.some(([base, bits]) => {
      const size = 2 ** (32 - bits);
      const start = v4num(base);
      return n >= start && n < start + size;
    });
  }
  if (!net.isIPv6(ip)) return true;
  const v6 = ip.toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateAddress(mapped[1]);
  if (v6 === '::' || v6 === '::1' || v6.startsWith('::ffff:')) return true;
  const first = parseInt(v6.split(':')[0] || '0', 16);
  return (
    (first & 0xfe00) === 0xfc00 || // unique local fc00::/7 (Tailscale uses fd7a:115c:a1e0::/48)
    (first & 0xffc0) === 0xfe80 || // link-local
    (first & 0xff00) === 0xff00 // multicast
  );
}

// The public address to connect to, or null when the host resolves to nothing usable.
// Every resolved address must be public, so a name cannot smuggle in a private one.
export async function resolvePublic(host) {
  host = host.replace(/^\[|\]$/g, '');
  let addrs;
  try {
    addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
  } catch {
    return null;
  }
  if (!addrs.length || addrs.some(isPrivateAddress)) return null;
  return addrs[0];
}
