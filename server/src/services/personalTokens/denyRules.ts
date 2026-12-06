// ─────────────────────────────────────────────────────────────────────────────
// THE deny list of the personal tokens (obp_…), in one place. Whatever the
// token's rights — even mode 'all' of a platform administrator — these panel
// routes answer 403 tokenForbidden. They either belong to another credential
// (/api/v1, /api/site-api), write the session or the user's own credentials
// (sign-in, profile, password, 2FA, the tokens themselves), create other
// credentials (access keys, connector consent, logins), take over another
// login (password / second factor / profile of another user, webmail sign-in)
// or weaken the protections that keep a human in the loop (decisions on
// protected actions, the protection matrix, the key security policy, the
// platform configuration: SSO, force_2fa…). Paths are relative to /api.
// Matched on the decoded, slash-collapsed, LOWER-CASED path: a case or
// encoding variant is refused too (routing is case-sensitive anyway).
// Tested by denyRules.test.ts; list_api_endpoints leaves these routes out.
// ─────────────────────────────────────────────────────────────────────────────

export interface TokenDenyRule {
  /** '*' = every method; 'write' = every method but GET / HEAD / OPTIONS. */
  methods: '*' | 'write' | readonly string[];
  pattern: RegExp;
  why: string;
}

const SEG = '[^/]+';
const re = (s: string) => new RegExp(s);

export const TOKEN_DENY_RULES: readonly TokenDenyRule[] = [
  { methods: '*', pattern: /^\/v1(\/|$)/, why: 'the account-key API (/api/v1) takes obk_ keys only' },
  { methods: '*', pattern: /^\/site-api(\/|$)/, why: 'the site API takes site tokens only' },
  { methods: '*', pattern: /^\/auth(\/|$)/, why: 'sign-in, sign-out, SSO and session routes' },
  { methods: '*', pattern: /^\/profile(\/|$)/, why: 'the profile: password, second factor, e-mail, personal tokens' },
  { methods: '*', pattern: /^\/setup(\/|$)/, why: 'the setup wizard' },
  { methods: '*', pattern: /^\/oauth(\/|$)/, why: 'consent of the Claude connectors' },
  { methods: '*', pattern: /^\/tenants?\/switch\/?$/, why: 'switching workspace writes the session (use the X-Oblimint-Tenant header)' },
  { methods: 'write', pattern: re('^/accounts/' + SEG + '/api-keys(/|$)'), why: 'creating, changing or rotating access keys' },
  { methods: ['POST'], pattern: /^\/users\/?$/, why: 'creating a login (a credential outliving the token)' },
  { methods: ['PUT', 'PATCH'], pattern: re('^/users/' + SEG + '/?$'), why: "changing another login's profile (role, e-mail)" },
  { methods: 'write', pattern: re('^/users/' + SEG + '/password/?$'), why: "another user's password" },
  { methods: 'write', pattern: re('^/users/' + SEG + '/2fa(/|$)'), why: "another user's second factor" },
  { methods: '*', pattern: re('^/users/' + SEG + '/personal-tokens(/|$)'), why: 'personal tokens are managed in the panel only' },
  { methods: ['POST'], pattern: re('^/accounts/' + SEG + '/users/?$'), why: 'creating or attaching a client login (a credential outliving the token)' },
  { methods: ['PUT', 'PATCH'], pattern: re('^/accounts/' + SEG + '/users/' + SEG + '/?$'), why: "changing a client login's profile (e-mail)" },
  { methods: 'write', pattern: re('^/accounts/' + SEG + '/users/' + SEG + '/password/?$'), why: "a client login's password" },
  { methods: 'write', pattern: re('^/mail/mailboxes/' + SEG + '/webmail-session/?$'), why: 'signing in to a webmail' },
  { methods: 'write', pattern: /^\/pending-actions(\/|$)/, why: 'decisions on protected actions belong to a human' },
  { methods: 'write', pattern: /^\/restrictions(\/|$)/, why: 'the protection matrix of the actions' },
  { methods: 'write', pattern: /^\/system\/key-security(\/|$)/, why: 'the IP security policy of the keys and tokens' },
  { methods: 'write', pattern: /^\/admin\/config(\/|$)/, why: 'the platform configuration (SSO, force_2fa…)' },
];

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * The normalised form of a path relative to /api: decoded, slashes collapsed,
 * lower-cased. null when it cannot be decoded (refused).
 */
export function normaliseApiPath(apiPath: string): string | null {
  let p: string;
  try { p = decodeURIComponent(apiPath); } catch { return null; }
  if (p.includes('\\') || p.includes('\0')) return null;
  p = p.replace(/\/{2,}/g, '/').toLowerCase();
  if (!p.startsWith('/')) p = `/${p}`;
  // Dot segments never reach a route as such: refused rather than guessed.
  if (/(^|\/)\.{1,2}(\/|$)/.test(p)) return null;
  return p;
}

/** Why a token may not call `method` `apiPath` (relative to /api), or null when it may. */
export function tokenDenial(method: string, apiPath: string): string | null {
  const m = String(method || 'GET').toUpperCase();
  const p = normaliseApiPath(apiPath);
  if (p === null) return 'malformed path';
  for (const r of TOKEN_DENY_RULES) {
    const applies = r.methods === '*' ? true : r.methods === 'write' ? !READ_METHODS.has(m) : r.methods.includes(m);
    if (applies && r.pattern.test(p)) return r.why;
  }
  return null;
}

/** Read-only tokens: only these methods. */
export function readOnlyAllows(method: string): boolean {
  return READ_METHODS.has(String(method || '').toUpperCase());
}
