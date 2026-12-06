import type { NextFunction, Request, Response } from 'express';
import rateLimit, { MemoryStore } from 'express-rate-limit';
import { PERSONAL_TOKEN_TENANT_HEADER } from '@oblimint/shared';
import { AppError } from '../../middleware/errorHandler';
import { ipKey } from '../../middleware/rateLimiter';
import { ADDRESS_BANNED_MESSAGE, recordKeySurfaceFailure } from '../../middleware/keySurfaceGate';
import { clientAddress, clientIp } from '../../utils/clientIp';
import { logger } from '../../utils/logger';
import { keySurfaceGuard } from '../security/keySurfaceGuard';
import { runWithToken, type PersonalTokenContext } from './context';
import { readOnlyAllows, tokenDenial } from './denyRules';
import { personalTokensService } from './personalTokens.service';

// ─────────────────────────────────────────────────────────────────────────────
// Authentication of the personal tokens (Authorization: Bearer obp_…) on
// /api/* and /mcp. Mounted in app.ts BEFORE the session middleware: a token
// request gets a SYNTHETIC session object (express-session sees req.session
// already set and does nothing: no cookie, nothing read from nor written to
// the session store). Its role is 'admin' only when the token keeps the
// platform administration; the rest of the clamp is context.ts.
//
// Every use: address not banned, token valid (not revoked / expired, its
// addresses, an address required by the key security policy), user active
// and not held by force_2fa, workspace within the token and the user, deny
// list (denyRules.ts), read-only. A refused token is counted on the key
// surfaces' guard (surface 'personal': escalating bans) and by a per-address
// limiter; a valid one is rate-limited per token (1 200 / min, like a key).
// An invalid obp_ never falls back on the cookie session.
// ─────────────────────────────────────────────────────────────────────────────

const PERSONAL_MAX_PER_MIN = 1200;
/** Requests whose token was valid (refused later or not): never counted as a guess by the failure limiter. */
const verified = new WeakSet<Request>();
const perTokenStore = new MemoryStore();

function bearerOf(req: Request): string {
  const h = req.headers.authorization;
  return typeof h === 'string' && /^Bearer\s+/i.test(h) ? h.replace(/^Bearer\s+/i, '').trim() : '';
}

/** The request carries a personal token (whatever its validity). */
export function carriesPersonalToken(req: Request): boolean {
  return bearerOf(req).startsWith('obp_');
}

function tokenSurfacePath(path: string): 'api' | 'mcp' | null {
  if (path === '/mcp' || path.startsWith('/mcp/')) return 'mcp';
  if (path === '/api' || path.startsWith('/api/')) return 'api';
  return null;
}

/** Refused tokens: 20 / 15 min per address (successes not counted), before any database work. */
export const personalTokenFailureLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req) => verified.has(req),
  skip: (req) => !carriesPersonalToken(req) || tokenSurfacePath(req.path) === null,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `ptoken-auth:${ipKey(clientIp(req))}`,
  message: { success: false, error: 'Too many invalid tokens, try again later', code: 'rateLimited' },
});

/** Per token, after authentication: 1 200 requests / min. */
export const personalTokenLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: PERSONAL_MAX_PER_MIN,
  store: perTokenStore,
  skip: (req) => !req.personalToken,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `ptoken:${req.personalToken?.id ?? ipKey(clientIp(req))}`,
  message: { success: false, error: 'Too many requests for this personal token, slow down', code: 'rateLimited' },
});

/** One more operation of the token in its window (each tools/call of an MCP batch). false: over the limit. */
export async function countTokenRequest(ctx: PersonalTokenContext): Promise<boolean> {
  const hit = await perTokenStore.increment(`ptoken:${ctx.id}`);
  return hit.totalHits <= PERSONAL_MAX_PER_MIN;
}

function deny(res: Response, status: number, error: string, code: string, details?: unknown): void {
  res.status(status).json({ success: false, error, code, ...(details !== undefined ? { details } : {}) });
}

/** The session object of a token request: never stored, never a cookie; a regenerate / destroy ends it. */
function syntheticSession(ctx: PersonalTokenContext): Record<string, unknown> {
  const sess: Record<string, unknown> = {
    userId: ctx.userId,
    username: ctx.username,
    role: ctx.platformAdmin ? 'admin' : 'user',
    currentTenantId: ctx.tenantId,
    id: `ptoken-${ctx.id}`,
    cookie: { maxAge: null, originalMaxAge: null, expires: null, httpOnly: true, path: '/', secure: true, sameSite: 'lax' },
  };
  const end = (cb?: (err?: unknown) => void) => { delete sess.userId; delete sess.role; if (cb) cb(); return sess; };
  Object.defineProperties(sess, {
    regenerate: { value: end, enumerable: false },
    destroy: { value: end, enumerable: false },
    save: { value: (cb?: (err?: unknown) => void) => { if (cb) cb(); return sess; }, enumerable: false },
    reload: { value: (cb?: (err?: unknown) => void) => { if (cb) cb(); return sess; }, enumerable: false },
    touch: { value: () => sess, enumerable: false },
    resetMaxAge: { value: () => sess, enumerable: false },
  });
  return sess;
}

export async function personalTokenAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const raw = bearerOf(req);
  if (!raw.startsWith('obp_')) { next(); return; }
  const surface = tokenSurfacePath(req.path);
  // Elsewhere (/auth, /oauth/token…) the header means nothing: the request goes on as any other.
  if (surface === null) { next(); return; }
  try {
    const addr = clientAddress(req);
    const ip = addr.ip || clientIp(req) || '';
    try {
      if (await keySurfaceGuard.addressBanned(ip, { relay: addr.relay })) { deny(res, 403, ADDRESS_BANNED_MESSAGE, 'addressBanned'); return; }
    } catch (err) { logger.warn({ err }, 'personal tokens: ban check unavailable'); }

    const result = await personalTokensService.verify(raw, ip);
    if (!result.ok) {
      req.keySurface = 'personal';
      if (await recordKeySurfaceFailure(req, 'personal', result.reason)) { deny(res, 403, ADDRESS_BANNED_MESSAGE, 'addressBanned'); return; }
      res.setHeader('WWW-Authenticate', 'Bearer realm="oblimint", error="invalid_token"');
      deny(res, 401, 'Invalid, expired or revoked personal token (Authorization: Bearer obp_…)', 'invalidToken', { reason: result.reason });
      return;
    }

    verified.add(req);
    const header = req.get(PERSONAL_TOKEN_TENANT_HEADER);
    let ctx: PersonalTokenContext;
    try {
      ctx = await personalTokensService.contextFor(result.row, result.user, header);
    } catch (err) {
      if (err instanceof AppError) { deny(res, err.statusCode, err.message, err.code ?? 'tokenTenantForbidden', err.details); return; }
      throw err;
    }

    if (surface === 'api') {
      const apiPath = req.path.slice('/api'.length) || '/';
      const why = tokenDenial(req.method, apiPath);
      if (why) { deny(res, 403, `Not available to a personal token: ${why}. Ask the human to do it in the panel.`, 'tokenForbidden'); return; }
      if (ctx.readOnly && !readOnlyAllows(req.method)) { deny(res, 403, 'This personal token is read-only (GET / HEAD only)', 'tokenReadOnly'); return; }
    }

    (req as unknown as { session: unknown }).session = syntheticSession(ctx);
    (req as unknown as { sessionID: string }).sessionID = `ptoken-${ctx.id}`;
    req.personalToken = ctx;
    runWithToken(ctx, () => next());
  } catch (err) {
    next(err);
  }
}
