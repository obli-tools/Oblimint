import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normaliseApiPath, readOnlyAllows, tokenDenial, TOKEN_DENY_RULES } from './denyRules';
import { apiRequestPathRefusal } from './mcp';

// The deny list of the personal tokens (denyRules.ts): every rule, its case / encoding variants, and what stays
// reachable (the migration module, the hosting objects, reads of the protected areas).

test('never reachable with a token, whatever the method', () => {
  for (const p of ['/auth/me', '/auth/login', '/auth', '/profile', '/profile/password', '/profile/2fa/totp', '/profile/personal-tokens',
    '/setup/status', '/oauth/authorize', '/v1/sites', '/v1', '/site-api/x', '/users/5/personal-tokens', '/users/5/personal-tokens/3']) {
    for (const m of ['GET', 'POST', 'PUT', 'DELETE']) assert.ok(tokenDenial(m, p), `${m} ${p} must be denied`);
  }
});

test('session writes, credentials of others and protections are denied', () => {
  const denied: Array<[string, string]> = [
    ['POST', '/tenant/switch'], ['POST', '/tenants/switch'],
    ['POST', '/accounts/3/api-keys'], ['PUT', '/accounts/3/api-keys/9'], ['POST', '/accounts/3/api-keys/9/rotate-secret'], ['DELETE', '/accounts/3/api-keys/9'],
    ['POST', '/users'], ['PUT', '/users/7'], ['PUT', '/users/7/password'], ['DELETE', '/users/7/2fa'],
    ['POST', '/accounts/3/users'], ['PUT', '/accounts/3/users/8'], ['PUT', '/accounts/3/users/8/password'],
    ['POST', '/mail/mailboxes/4/webmail-session'],
    ['POST', '/pending-actions/4/confirm'], ['POST', '/pending-actions/4/approve'], ['POST', '/pending-actions/4/deny'],
    ['PUT', '/restrictions'], ['PUT', '/restrictions/floor'],
    ['PUT', '/system/key-security'], ['POST', '/system/key-security/trust'],
    ['PUT', '/admin/config/force_2fa'], ['PUT', '/admin/config/obligate'], ['PUT', '/admin/config/platform'],
  ];
  for (const [m, p] of denied) assert.ok(tokenDenial(m, p), `${m} ${p} must be denied`);
});

test('case, encoding and slash variants are denied too; undecodable paths are refused', () => {
  for (const p of ['/PROFILE', '/Profile/password', '/%70rofile', '//profile', '/auth%2Fme', '/Users/7/Password', '/ACCOUNTS/3/API-KEYS']) {
    assert.ok(tokenDenial('PUT', p), `PUT ${p}`);
  }
  assert.equal(tokenDenial('GET', '/%E0%A4%A'), 'malformed path');
  assert.equal(tokenDenial('GET', '/sites/../profile'), 'malformed path');
  assert.equal(normaliseApiPath('/a//b'), '/a/b');
});

test('what a migration needs stays reachable', () => {
  const allowed: Array<[string, string]> = [
    ['GET', '/accounts'], ['POST', '/accounts'], ['GET', '/accounts/3/api-keys'], ['GET', '/accounts/3/users'], ['PUT', '/accounts/3/users/8/active'],
    ['GET', '/users'], ['DELETE', '/users/7'], ['PUT', '/users/7/tenants'],
    ['POST', '/system/migration/sources'], ['POST', '/system/migration/plans/2/runs'], ['POST', '/system/migration/cutover/5/switch'],
    ['GET', '/pending-actions'], ['GET', '/restrictions'], ['GET', '/system/key-security'], ['GET', '/admin/config'],
    ['POST', '/sites'], ['PUT', '/mail/mailboxes/4/password'], ['POST', '/accounts/3/file-access/password'], ['GET', '/tenants'],
  ];
  for (const [m, p] of allowed) assert.equal(tokenDenial(m, p), null, `${m} ${p} must stay reachable`);
});

test('every rule has a reason; read-only lets GET / HEAD / OPTIONS only', () => {
  for (const r of TOKEN_DENY_RULES) assert.ok(r.why.length > 5);
  assert.ok(readOnlyAllows('GET') && readOnlyAllows('head') && readOnlyAllows('OPTIONS'));
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal(readOnlyAllows(m), false);
});

test('api_request paths: /api/ only, never /api/v1, no query, no dot segment', () => {
  assert.equal(apiRequestPathRefusal('/api/accounts'), null);
  assert.equal(apiRequestPathRefusal('/api/system/migration/plans/3'), null);
  for (const p of ['/mcp', '/api', '/auth/me', '/api/v1/sites', '/api/V1/sites', '/api/sites?x=1', '/api/../mcp', '/api/sites/%2e%2e/x', '/api/a b', 'http://x/api/a']) {
    assert.ok(apiRequestPathRefusal(p), p);
  }
});
