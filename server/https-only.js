// "HTTPS only": plain-http requests from the remote browser are sent to https instead, and
// are never retried over http when that fails.
import net from 'node:net';
import { isPrivateAddress } from './netpolicy.js';

// Hosts that cannot have a public certificate (a router's settings page, a local dev server,
// alight's own loopback helpers) stay on http.
export function exemptFromHttpsOnly(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (net.isIP(host)) return isPrivateAddress(host);
  return !host.includes('.') || /\.(localhost|local|lan|internal|home\.arpa)$/.test(host);
}

// The https URL for a plain-http one, or null when it should be left alone.
export function upgradedUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' || exemptFromHttpsOnly(url.hostname)) return null;
  url.protocol = 'https:';
  if (url.port === '80') url.port = '';
  return url.href;
}
