import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

// config.js reads the environment once at import, so each case is its own process.
const trustProxy = (value) => {
  const env = { ...process.env };
  delete env.ALIGHT_TRUST_PROXY;
  if (value !== undefined) env.ALIGHT_TRUST_PROXY = value;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', "import { config } from './server/config.js'; console.log(config.trustProxy)"], { env, encoding: 'utf8', cwd: new URL('..', import.meta.url) });
  return out.trim() === 'true';
};

test('ALIGHT_TRUST_PROXY is off unless it is exactly 1', () => {
  assert.equal(trustProxy(undefined), false);
  assert.equal(trustProxy('0'), false);
  assert.equal(trustProxy(''), false);
  assert.equal(trustProxy('true'), false);
  assert.equal(trustProxy('1'), true);
});
