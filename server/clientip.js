// The address a request came from, for the login rate limit. Behind a trusted reverse proxy
// (Tailscale serve) that is the last X-Forwarded-For entry: the proxy appends the address it
// saw, so anything before it came from the client and could be forged to dodge the limit.
export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    if (fwd) return fwd.split(',').at(-1).trim();
  }
  return req.socket.remoteAddress ?? 'unknown';
}
