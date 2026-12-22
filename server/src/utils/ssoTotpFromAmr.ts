/**
 * What the amr (RFC 8176) of an Obligate sign-in says about a TOTP enrolled
 * at Obligate (users.sso_totp_enabled, read by the sensitive actions: an SSO
 * approver proves himself with an Obligate TOTP code):
 *   'otp'                       → true  (the TOTP served this sign-in)
 *   a passkey / security key    → null  (says nothing about the TOTP: left as
 *     ('swk' / 'hwk' / 'mfa')             it is — it used to be set to false,
 *                                         and an approver WITH a TOTP who
 *                                         signed in with his passkey could no
 *                                         longer approve, 2026-12-22)
 *   password alone              → false (Obligate asks a second factor
 *                                         whenever the account has one)
 *   absent / empty              → null  (older Obligate: unknown)
 */
export function ssoTotpFromAmr(amr: unknown): boolean | null {
  if (!Array.isArray(amr) || amr.length === 0) return null;
  if (amr.includes('otp')) return true;
  if (amr.includes('swk') || amr.includes('hwk') || amr.includes('mfa')) return null;
  return false;
}
