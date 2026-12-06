import { AsyncLocalStorage } from 'async_hooks';

// ─────────────────────────────────────────────────────────────────────────────
// Request-scoped clamp of a personal token (obp_…). The panel's permission
// helpers take a user id, not a request (permissionService, actorForUser,
// userScope, windows/guarantor): the token's restriction is carried by an
// AsyncLocalStorage installed by the token middleware around the rest of the
// request. Every helper asks clampFor(userId): it applies only to the token's
// own user (a background job spawned by the request and looking at ANOTHER
// user is untouched) and it can only REMOVE rights, never add any.
// ─────────────────────────────────────────────────────────────────────────────

export interface PersonalTokenContext {
  id: number;
  name: string;
  userId: number;
  username: string;
  /** users.kind */
  kind: 'staff' | 'client';
  /** users.role in the database (the user's real platform role). */
  userRole: string;
  /** Effective platform administration: the user is one AND the token allows it. */
  platformAdmin: boolean;
  /** Capabilities kept by the token (staff and client names); null = every one of the user's (mode 'all'). */
  caps: ReadonlySet<string> | null;
  readOnly: boolean;
  /** Workspaces the token may use; null = every one the user reaches. */
  tenantIds: readonly number[] | null;
  /** Workspace of this request. */
  tenantId: number;
}

declare global {
  namespace Express {
    interface Request {
      /** Set by personalTokenAuth (Bearer obp_… on /api/* and /mcp). */
      personalToken?: PersonalTokenContext;
    }
  }
}

const storage = new AsyncLocalStorage<PersonalTokenContext>();

/** Runs `fn` (the rest of the request) under the token's clamp. */
export function runWithToken<T>(ctx: PersonalTokenContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/** The active token context, whoever it concerns. */
export function currentToken(): PersonalTokenContext | null {
  return storage.getStore() ?? null;
}

/** The token clamp that applies to `userId` (null: no token, or another user). */
export function clampFor(userId: number | null | undefined): PersonalTokenContext | null {
  const ctx = storage.getStore();
  if (!ctx || userId === null || userId === undefined) return null;
  return Number(userId) === ctx.userId ? ctx : null;
}

/** May this user's platform-admin bypass apply now? (false under a token that does not allow it). */
export function adminBypassAllowed(userId: number | null | undefined): boolean {
  const c = clampFor(userId);
  return !c || c.platformAdmin;
}

/** The capability list of `userId`, narrowed by the token. */
export function clampCaps<T extends string>(userId: number | null | undefined, caps: Iterable<T>): T[] {
  const c = clampFor(userId);
  const list = [...caps];
  if (!c || c.caps === null) return list;
  const keep = c.caps;
  return list.filter((x) => keep.has(x));
}

/** Does the token keep `cap` for `userId`? (true without a token). */
export function tokenKeeps(userId: number | null | undefined, cap: string): boolean {
  const c = clampFor(userId);
  return !c || c.caps === null || c.caps.has(cap);
}
