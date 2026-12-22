import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ssoTotpFromAmr } from './ssoTotpFromAmr';

test('otp → TOTP known; password alone → none; a passkey sign-in or no amr → unknown (left as it is)', () => {
  assert.equal(ssoTotpFromAmr(['pwd', 'otp']), true);
  assert.equal(ssoTotpFromAmr(['pwd', 'otp', 'mfa']), true);
  assert.equal(ssoTotpFromAmr(['pwd']), false);
  assert.equal(ssoTotpFromAmr(['swk', 'user']), null);
  assert.equal(ssoTotpFromAmr(['pwd', 'hwk', 'mfa']), null);
  assert.equal(ssoTotpFromAmr([]), null);
  assert.equal(ssoTotpFromAmr(undefined), null);
});
