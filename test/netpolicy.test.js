import assert from 'node:assert/strict';
import test from 'node:test';
import { BLOCKED_PORTS, isPrivateAddress, resolvePublic } from '../server/netpolicy.js';

test('private, loopback, Tailscale, link-local and reserved addresses are blocked', () => {
  for (const ip of [
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '100.100.1.2', '100.127.255.255', '127.0.0.1', '169.254.169.254',
    '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.168.1.1', '198.18.0.1', '198.19.255.255', '224.0.0.1', '255.255.255.255',
    '::', '::1', 'fc00::1', 'fd7a:115c:a1e0::1', 'fe80::1', 'ff02::1', '::ffff:10.0.0.1', '::ffff:127.0.0.1', '::ffff:a00:1',
    'not-an-ip',
  ]) assert.ok(isPrivateAddress(ip), ip);
});

test('public addresses are allowed, including just outside the blocked ranges', () => {
  for (const ip of [
    '8.8.8.8', '210.68.8.21', '222.73.0.111', '100.63.255.255', '100.128.0.0', '172.15.255.255', '172.32.0.0',
    '192.0.1.1', '198.17.255.255', '198.20.0.0', '223.255.255.255', '2001:4860:4860::8888', '::ffff:8.8.8.8',
  ]) assert.ok(!isPrivateAddress(ip), ip);
});

test('mail ports are blocked', () => {
  assert.deepEqual([...BLOCKED_PORTS].sort((a, b) => a - b), [25, 465, 587]);
});

test('resolvePublic returns public literals and refuses private ones and names that resolve to them', async () => {
  assert.equal(await resolvePublic('8.8.8.8'), '8.8.8.8');
  assert.equal(await resolvePublic('10.0.0.1'), null);
  assert.equal(await resolvePublic('100.100.1.2'), null);
  assert.equal(await resolvePublic('[::1]'), null);
  assert.equal(await resolvePublic('localhost'), null);
  assert.equal(await resolvePublic('does-not-exist.invalid'), null);
});
