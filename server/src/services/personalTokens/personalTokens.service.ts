import crypto from 'crypto';
import type { Request } from 'express';
import {
  CLIENT_CAPABILITIES, DEFAULT_KEY_SECURITY_SETTINGS, MASTER_TENANT_ID, PERSONAL_TOKEN_MAX_IPS, PERSONAL_TOKEN_MAX_PER_USER, PERSONAL_TOKEN_NAME_MAX,
  PERSONAL_TOKEN_RE, isMasterTenant,
  type ApiKeyVerifyFailure, type KeySecuritySettings, type PersonalToken, type PersonalTokenCreate, type PersonalTokenCreated,
  type PersonalTokenOptions, type PersonalTokenRights, type PersonalTokenTenantScope,
} from '@oblimint/shared';
import { db } from '../../db';
import { AppError } from '../../middleware/errorHandler';
import { twoFactorSetupRequired } from '../../middleware/sessionUserGuard';
import { auditService } from '../audit.service';
import { appConfigService } from '../appConfig.service';
import { normalizeCidr } from '../firewall/addresses';
import { clientCapabilities } from '../hosting/rows';
import { permissionService } from '../permission.service';
import { platformSettings } from '../platformSettings';
import { ipMatcher } from '../security/keySurfaceRules';
import type { PersonalTokenContext } from './context';

// ─────────────────────────────────────────────────────────────────────────────
// Personal access tokens (shared/src/personalTokens.ts): storage, creation
// from the profile, verification at every use. The secret is never stored
// (sha256, compared in constant time). A token acts as its user: every use
// re-reads the user (active, force_2fa), the token (revoked, expired,
// addresses) and the platform's key security policy (an address may be
// mandatory). The clamp itself (rights ∩ token) is in context.ts.
// ─────────────────────────────────────────────────────────────────────────────

const LAST_USED_EVERY_MS = 60_000;
const MAX_EXPIRY_DAYS = 365;

export interface TokenRow {
  id: number;
  user_id: number;
  name: string;
  token_hash: string;
  prefix: string;
  rights: unknown;
  read_only: boolean;
  tenant_scope: PersonalTokenTenantScope;
  tenant_ids: unknown;
  allowed_ips: unknown;
  expires_at: Date | string | null;
  created_at: Date | string;
  last_used_at: Date | string | null;
  last_used_ip: string | null;
  revoked_at: Date | string | null;
}

interface UserRow {
  id: number;
  username: string;
  kind: string | null;
  role: string;
  is_active: boolean;
}

const iso = (v: Date | string | null | undefined): string | null => (v ? new Date(v).toISOString() : null);

function json(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function strings(raw: unknown): string[] {
  const v = json(raw);
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
}

function ints(raw: unknown): number[] {
  const v = json(raw);
  return Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
}

/** Stored rights, tolerant: anything unreadable is the narrowest (nothing). */
export function rightsOf(raw: unknown): PersonalTokenRights {
  const v = json(raw) as { mode?: unknown; caps?: unknown; platformAdmin?: unknown } | null;
  if (v && v.mode === 'all') return { mode: 'all' };
  const caps = v && Array.isArray(v.caps) ? v.caps.filter((c): c is string => typeof c === 'string') : [];
  return { mode: 'selected', caps, platformAdmin: !!v && v.platformAdmin === true };
}

export function hashToken(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function generateToken(id: number): { token: string; hash: string; prefix: string } {
  const secret = crypto.randomBytes(32).toString('base64url');
  const token = `obp_${id}_${secret}`;
  return { token, hash: hashToken(token), prefix: `obp_${id}_${secret.slice(0, 6)}` };
}

export function parseToken(raw: unknown): number | null {
  const m = PERSONAL_TOKEN_RE.exec(typeof raw === 'string' ? raw : '');
  return m ? Number(m[1]) : null;
}

function tokenMatches(raw: string, storedHash: string): boolean {
  const valid = typeof storedHash === 'string' && /^[0-9a-f]{64}$/.test(storedHash);
  const a = Buffer.from(hashToken(raw), 'hex');
  const b = Buffer.from(valid ? storedHash : '0'.repeat(64), 'hex');
  return crypto.timingSafeEqual(a, b) && valid;
}

async function keySecurity(): Promise<KeySecuritySettings> {
  try { return await platformSettings.section('keySecurity'); } catch { return { ...DEFAULT_KEY_SECURITY_SETTINGS }; }
}

/**
 * An address is mandatory on a personal token when the platform requires one on the keys, or when one of the
 * workspaces the token may reach requires it (tenants.key_require_ip = true). Scope 'all': any of the user's.
 */
export async function personalIpRequired(userId: number, tenantScope: PersonalTokenTenantScope, tenantIds: number[]): Promise<boolean> {
  const ks = await keySecurity();
  if (ks.requireIp) return true;
  const q = db('tenants').where({ key_require_ip: true });
  if (tenantScope === 'selected') q.whereIn('id', tenantIds.length ? tenantIds : [0]);
  else q.whereIn('id', db('user_tenants').where({ user_id: userId }).select('tenant_id'));
  return !!(await q.first('id'));
}

async function userRow(userId: number): Promise<UserRow | undefined> {
  return await db('users').where({ id: userId }).first('id', 'username', 'kind', 'role', 'is_active') as UserRow | undefined;
}

const isPlatformAdminUser = (u: UserRow) => u.kind !== 'client' && u.role === 'admin';

/** Every capability the user really holds somewhere (unclamped). */
async function holdableCaps(u: UserRow): Promise<string[]> {
  const out = new Set<string>();
  if (u.kind === 'client') {
    const rows = await db('account_users').where({ user_id: u.id }).select('capabilities') as Array<{ capabilities: unknown }>;
    for (const r of rows) for (const c of clientCapabilities(r.capabilities)) out.add(c);
    return CLIENT_CAPABILITIES.filter((c) => out.has(c));
  }
  if (isPlatformAdminUser(u)) {
    const sets = await db('permission_sets').select('capabilities') as Array<{ capabilities: unknown }>;
    for (const s of sets) for (const c of strings(s.capabilities)) out.add(c);
  } else {
    const tids = await db('user_tenants').where({ user_id: u.id }).pluck('tenant_id') as number[];
    for (const tid of tids) for (const c of await permissionService.listUnclampedTenantCapabilities(u.id, Number(tid))) out.add(c);
  }
  return [...out].sort();
}

/** Workspaces the user may give a token (platform admin: every one, capped). */
async function offeredTenants(u: UserRow): Promise<Array<{ id: number; name: string; slug: string }>> {
  const q = db('tenants').orderBy('tenants.id').limit(500);
  if (!isPlatformAdminUser(u)) q.join('user_tenants as ut', 'ut.tenant_id', 'tenants.id').where('ut.user_id', u.id);
  const rows = await q.select('tenants.id', 'tenants.name', 'tenants.slug') as Array<{ id: number; name: string; slug: string }>;
  return rows.map((r) => ({ id: Number(r.id), name: r.name, slug: r.slug }));
}

async function tenantNames(ids: number[]): Promise<Map<number, string>> {
  if (!ids.length) return new Map();
  const rows = await db('tenants').whereIn('id', ids).select('id', 'name') as Array<{ id: number; name: string }>;
  return new Map(rows.map((r) => [Number(r.id), r.name]));
}

async function toViews(rows: TokenRow[]): Promise<PersonalToken[]> {
  const names = await tenantNames([...new Set(rows.flatMap((r) => ints(r.tenant_ids)))]);
  return rows.map((r) => {
    const tenantIds = ints(r.tenant_ids);
    const expired = !!r.expires_at && new Date(r.expires_at).getTime() <= Date.now();
    return {
      id: Number(r.id), userId: Number(r.user_id), name: r.name, prefix: r.prefix, rights: rightsOf(r.rights), readOnly: !!r.read_only,
      tenantScope: r.tenant_scope === 'selected' ? 'selected' : 'all', tenantIds, tenantNames: tenantIds.map((id) => names.get(id) ?? null),
      allowedIps: strings(r.allowed_ips), expiresAt: iso(r.expires_at), createdAt: iso(r.created_at) as string,
      lastUsedAt: iso(r.last_used_at), lastUsedIp: r.last_used_ip ?? null, revokedAt: iso(r.revoked_at),
      active: !r.revoked_at && !expired,
    };
  });
}

function liveQuery(userId: number) {
  return db('personal_tokens').where({ user_id: userId }).whereNull('revoked_at')
    .where((b) => b.whereNull('expires_at').orWhere('expires_at', '>', new Date()));
}

/** Origin of the panel for the snippets: the configured panel host name, else the request's origin. */
export async function panelOriginOf(req: Request | null): Promise<string> {
  try {
    const host = await appConfigService.get('panel_hostname');
    if (host && /^[a-z0-9.-]+(:\d+)?$/i.test(host)) return `https://${host}`;
  } catch { /* request origin */ }
  if (req) {
    const host = req.get?.('host');
    if (host && /^[a-z0-9.:[\]-]+$/i.test(host)) return `${req.protocol}://${host}`;
  }
  return '';
}

export type TokenVerifyResult =
  | { ok: true; row: TokenRow; user: UserRow }
  | { ok: false; reason: ApiKeyVerifyFailure };

export const personalTokensService = {
  async options(userId: number, req: Request | null): Promise<PersonalTokenOptions> {
    const u = await userRow(userId);
    if (!u || !u.is_active) throw new AppError(401, 'Authentication required');
    const live = await liveQuery(userId).count<{ n: string }[]>({ n: '*' }).first();
    return {
      platformAdmin: isPlatformAdminUser(u),
      kind: u.kind === 'client' ? 'client' : 'staff',
      capabilities: await holdableCaps(u),
      tenants: await offeredTenants(u),
      requireIp: await personalIpRequired(userId, 'all', []),
      maxTokens: PERSONAL_TOKEN_MAX_PER_USER,
      liveTokens: Number(live?.n ?? 0),
      panelOrigin: await panelOriginOf(req),
    };
  },

  async list(userId: number): Promise<PersonalToken[]> {
    return toViews(await db('personal_tokens').where({ user_id: userId }).orderBy('id', 'desc').limit(200) as TokenRow[]);
  },

  /** Platform administrator: the tokens of any user. */
  async listForUser(targetUserId: number): Promise<PersonalToken[]> {
    return this.list(targetUserId);
  },

  async create(req: Request, userId: number, input: PersonalTokenCreate): Promise<PersonalTokenCreated> {
    const u = await userRow(userId);
    if (!u || !u.is_active) throw new AppError(401, 'Authentication required');
    if (await twoFactorSetupRequired(userId)) {
      throw new AppError(403, 'Two-factor authentication must be set up before creating a personal token', 'twoFactorSetupRequired');
    }
    const name = String(input?.name ?? '').trim();
    if (!name || name.length > PERSONAL_TOKEN_NAME_MAX) throw new AppError(400, `name: 1 to ${PERSONAL_TOKEN_NAME_MAX} characters`, 'validation');

    // Rights: never more than what the user holds right now.
    const r = input?.rights as PersonalTokenRights | undefined;
    let rights: PersonalTokenRights;
    if (r && r.mode === 'all') rights = { mode: 'all' };
    else if (r && r.mode === 'selected') {
      if (!Array.isArray(r.caps) || r.caps.length > 200 || r.caps.some((c) => typeof c !== 'string')) throw new AppError(400, 'rights.caps: a list of capabilities', 'validation');
      const held = new Set(await holdableCaps(u));
      const caps = [...new Set(r.caps)];
      const missing = caps.filter((c) => !held.has(c));
      if (missing.length) throw new AppError(403, `You cannot give rights you do not hold (${missing.join(', ')})`, 'capabilityNotHeld', { missing });
      if (r.platformAdmin === true && !isPlatformAdminUser(u)) throw new AppError(403, 'Only a platform administrator may give the platform administration', 'capabilityNotHeld');
      if (!caps.length && r.platformAdmin !== true) throw new AppError(400, 'Tick at least one right', 'validation');
      rights = { mode: 'selected', caps: caps.sort(), platformAdmin: r.platformAdmin === true };
    } else throw new AppError(400, "rights.mode: 'all' or 'selected'", 'validation');

    // Workspaces: only the user's.
    const tenantScope: PersonalTokenTenantScope = input?.tenantScope === 'selected' ? 'selected' : 'all';
    let tenantIds: number[] = [];
    if (tenantScope === 'selected') {
      const wanted = Array.isArray(input?.tenantIds) ? [...new Set(input.tenantIds.map(Number))] : [];
      if (!wanted.length || wanted.length > 500 || wanted.some((n) => !Number.isInteger(n) || n <= 0)) throw new AppError(400, 'tenantIds: at least one workspace', 'validation');
      const offered = new Set((await offeredTenants(u)).map((t) => t.id));
      const outside = wanted.filter((id) => !offered.has(id));
      if (outside.length) throw new AppError(403, 'A selected workspace is not one of yours', 'tenantNotHeld', { tenantIds: outside });
      tenantIds = wanted.sort((a, b) => a - b);
    }

    const rawIps = Array.isArray(input?.allowedIps) ? input.allowedIps : [];
    if (rawIps.length > PERSONAL_TOKEN_MAX_IPS) throw new AppError(400, `At most ${PERSONAL_TOKEN_MAX_IPS} addresses`, 'validation');
    const allowedIps = [...new Set(rawIps.map((ip) => normalizeCidr(String(ip).trim(), { 4: 8, 6: 16 }).cidr))];
    if (!allowedIps.length && await personalIpRequired(userId, tenantScope, tenantIds)) {
      throw new AppError(400, 'An allowed IP address is mandatory on the access tokens of this platform', 'ipRequired');
    }

    let expiresAt: Date | null = null;
    const days = input?.expiresInDays === undefined ? 30 : input.expiresInDays;
    if (days !== null) {
      if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_EXPIRY_DAYS) {
        throw new AppError(400, `expiresInDays: 1 to ${MAX_EXPIRY_DAYS}, or null (never)`, 'validation');
      }
      expiresAt = new Date(Date.now() + days * 86_400_000);
    }

    const created = await db.transaction(async (trx) => {
      // Serialises the creations of one user (the live-token cap).
      await trx('users').where({ id: userId }).forUpdate().first('id');
      const live = await trx('personal_tokens').where({ user_id: userId }).whereNull('revoked_at')
        .where((b) => b.whereNull('expires_at').orWhere('expires_at', '>', new Date())).count<{ n: string }[]>({ n: '*' }).first();
      if (Number(live?.n ?? 0) >= PERSONAL_TOKEN_MAX_PER_USER) {
        throw new AppError(409, `At most ${PERSONAL_TOKEN_MAX_PER_USER} live personal tokens: revoke one first`, 'tooManyTokens', { limit: PERSONAL_TOKEN_MAX_PER_USER });
      }
      const [row] = await trx('personal_tokens').insert({
        user_id: userId, name, token_hash: hashToken(crypto.randomBytes(32).toString('hex')), prefix: 'obp_',
        rights: JSON.stringify(rights), read_only: input?.readOnly === true, tenant_scope: tenantScope, tenant_ids: JSON.stringify(tenantIds),
        allowed_ips: JSON.stringify(allowedIps), expires_at: expiresAt,
      }).returning('*') as TokenRow[];
      const g = generateToken(Number(row.id));
      const [done] = await trx('personal_tokens').where({ id: row.id }).update({ token_hash: g.hash, prefix: g.prefix }).returning('*') as TokenRow[];
      return { row: done, secret: g.token };
    });

    await auditService.logReq(req, 'personalToken.create', {
      resourceType: 'user', resourcePath: String(userId),
      details: { tokenId: Number(created.row.id), name, rights, readOnly: input?.readOnly === true, tenantScope, tenantIds, allowedIps, expiresAt: iso(expiresAt) },
    });
    return { token: (await toViews([created.row]))[0], secret: created.secret, panelOrigin: await panelOriginOf(req) };
  },

  /** Revokes a token of `ownerId` (the user himself, or a platform administrator: byAdmin). */
  async revoke(req: Request, actorId: number, ownerId: number, tokenId: number, byAdmin = false): Promise<PersonalToken> {
    if (!Number.isInteger(tokenId) || tokenId <= 0) throw new AppError(404, 'Token not found', 'notFound');
    const row = await db('personal_tokens').where({ id: tokenId, user_id: ownerId }).first() as TokenRow | undefined;
    if (!row) throw new AppError(404, 'Token not found', 'notFound');
    let done = row;
    if (!row.revoked_at) {
      [done] = await db('personal_tokens').where({ id: tokenId }).whereNull('revoked_at')
        .update({ revoked_at: db.fn.now(), revoked_by: actorId }).returning('*') as TokenRow[];
      done ??= (await db('personal_tokens').where({ id: tokenId }).first()) as TokenRow;
      // Its live requests for a decision go with it.
      await db('pending_actions').where({ personal_token_id: tokenId }).whereIn('status', ['pending', 'approved'])
        .update({ status: 'cancelled', reason: 'token revoked', decided_at: db.fn.now() });
      await auditService.logReq(req, byAdmin ? 'personalToken.revoke_admin' : 'personalToken.revoke', {
        resourceType: 'user', resourcePath: String(ownerId), details: { tokenId, name: row.name, ownerId },
      });
    }
    return (await toViews([done]))[0];
  },

  /** A raw token at one use: the row and its user, or why it is refused. */
  async verify(raw: string, ip: string): Promise<TokenVerifyResult> {
    const id = parseToken(raw);
    if (id === null) return { ok: false, reason: 'malformed' };
    const row = await db('personal_tokens').where({ id }).first() as TokenRow | undefined;
    const ok = tokenMatches(raw, row?.token_hash ?? ''); // same work whatever the id
    if (!row || !ok) return { ok: false, reason: 'unknown' };
    if (row.revoked_at) return { ok: false, reason: 'revoked' };
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return { ok: false, reason: 'expired' };
    const u = await userRow(Number(row.user_id));
    if (!u || !u.is_active) return { ok: false, reason: 'ownerInactive' };
    // force_2fa: a user who must still enroll a TOTP gets no session, nor a token acting for him.
    if (await twoFactorSetupRequired(u.id)) return { ok: false, reason: 'ownerInactive' };
    const ips = strings(row.allowed_ips);
    if (!ips.length && await personalIpRequired(u.id, row.tenant_scope, ints(row.tenant_ids))) return { ok: false, reason: 'ipRequired' };
    if (ips.length && !ipMatcher(ips)(ip)) return { ok: false, reason: 'ipNotAllowed' };
    if (!row.last_used_at || Date.now() - new Date(row.last_used_at).getTime() > LAST_USED_EVERY_MS || row.last_used_ip !== ip) {
      try {
        await db('personal_tokens').where({ id: row.id }).update({ last_used_at: db.fn.now(), last_used_ip: ip ? ip.slice(0, 64) : null });
      } catch { /* informational */ }
    }
    return { ok: true, row, user: u };
  },

  /**
   * The context of a verified token for one request: effective platform administration, kept capabilities,
   * workspace (header X-Oblimint-Tenant: id or slug; default master for an effective platform admin, else the
   * first of his workspaces), within the token's workspaces and the user's. 403 tokenTenantForbidden otherwise.
   */
  async contextFor(row: TokenRow, u: UserRow, tenantHeader: string | null | undefined): Promise<PersonalTokenContext> {
    const rights = rightsOf(row.rights);
    const platformAdmin = isPlatformAdminUser(u) && (rights.mode === 'all' || rights.platformAdmin);
    const scope: number[] | null = row.tenant_scope === 'selected' ? ints(row.tenant_ids) : null;
    const inScope = (id: number) => scope === null || scope.includes(id);
    const reachable = async (id: number): Promise<boolean> => {
      if (!inScope(id)) return false;
      if (platformAdmin) return !!(await db('tenants').where({ id }).first('id'));
      return !!(await db('user_tenants').where({ user_id: u.id, tenant_id: id }).first('user_id'));
    };

    let tenantId: number | null = null;
    const h = typeof tenantHeader === 'string' ? tenantHeader.trim() : '';
    if (h) {
      let id: number | null = null;
      if (/^\d{1,10}$/.test(h)) id = Number(h);
      else if (/^[a-z0-9][a-z0-9-]{0,99}$/i.test(h)) {
        const t = await db('tenants').where({ slug: h.toLowerCase() }).first('id') as { id: number } | undefined;
        id = t ? Number(t.id) : null;
      }
      if (id === null || !(await reachable(id))) {
        throw new AppError(403, 'This workspace is outside the token or the user', 'tokenTenantForbidden', { tenant: h.slice(0, 100) });
      }
      tenantId = id;
    } else if (platformAdmin && inScope(MASTER_TENANT_ID)) {
      tenantId = MASTER_TENANT_ID;
    } else {
      const q = db('tenants').orderBy('tenants.id').first('tenants.id');
      if (!platformAdmin) q.join('user_tenants as ut', 'ut.tenant_id', 'tenants.id').where('ut.user_id', u.id);
      if (scope !== null) q.whereIn('tenants.id', scope.length ? scope : [0]);
      const t = await q as { id: number } | undefined;
      tenantId = t ? Number(t.id) : null;
    }
    if (tenantId === null) throw new AppError(403, 'No workspace is reachable with this token', 'tokenTenantForbidden');

    return {
      id: Number(row.id), name: row.name, userId: u.id, username: u.username, kind: u.kind === 'client' ? 'client' : 'staff', userRole: String(u.role),
      platformAdmin, caps: rights.mode === 'all' ? null : new Set(rights.caps), readOnly: !!row.read_only, tenantIds: scope, tenantId,
    };
  },

  /** Workspaces the context may reach (whoami), capped. */
  async reachableTenants(ctx: PersonalTokenContext, cap = 100): Promise<Array<{ id: number; name: string; slug: string; master: boolean }>> {
    const q = db('tenants').orderBy('tenants.id').limit(cap);
    if (!ctx.platformAdmin) q.join('user_tenants as ut', 'ut.tenant_id', 'tenants.id').where('ut.user_id', ctx.userId);
    if (ctx.tenantIds !== null) q.whereIn('tenants.id', ctx.tenantIds.length ? [...ctx.tenantIds] : [0]);
    const rows = await q.select('tenants.id', 'tenants.name', 'tenants.slug') as Array<{ id: number; name: string; slug: string }>;
    return rows.map((r) => ({ id: Number(r.id), name: r.name, slug: r.slug, master: isMasterTenant(Number(r.id)) }));
  },

  holdableCaps: async (userId: number): Promise<string[]> => {
    const u = await userRow(userId);
    return u ? holdableCaps(u) : [];
  },
};
