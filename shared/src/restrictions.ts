// =============================================================================
// Oblimint — sensitive actions (three-level restrictions), ported from
// Obliance (server/src/services/restriction.service.ts) and adapted:
//
//   none        the action runs freely;
//   sensitive   a FRESH second factor of the acting user (panel: TOTP, or the
//               Obligate code of an SSO staff account; a trusted IP of the
//               last 24 h is honoured in the panel only). Through an access
//               key / connector: a CONFIRMATION by the key's owner, with his
//               code, in the panel (428 to the agent);
//   restricted  an APPROVAL by another authorised person (who also types his
//               own code). Panel: 202 pendingApproval; keys: 428.
//
// One map per tenant (tenants.action_restrictions), scoped by hosting
// accounts / sites (include / exclude) and by surface (`via`: all / keys /
// panel), plus an optional platform floor set by the master tenant
// (platformSettings.restrictions.floor) that no reseller can lower.
// Effective level = max(floor, target tenant's map, request tenant's map in
// god view). An approved request is a single-use token bound to the
// requester, the action and the HMAC of the frozen parameters: the requester
// (human or agent) sends the very same request again and consumes it.
// =============================================================================

export type RestrictionLevel = 'none' | 'restricted' | 'sensitive';
export type RestrictionScopeMode = 'all' | 'include' | 'exclude';
export type RestrictionVia = 'all' | 'keys' | 'panel';

export interface RestrictionScope {
  mode: RestrictionScopeMode;
  accountIds?: number[];
  siteIds?: number[];
}

export interface RestrictionEntry {
  level: Exclude<RestrictionLevel, 'none'>;
  scope: RestrictionScope;
  via: RestrictionVia;
}

export type RestrictionMap = Record<string, RestrictionEntry>;

/** Platform floor: minimal level per action, every tenant (no scope, every surface). */
export type RestrictionFloor = Record<string, Exclude<RestrictionLevel, 'none'>>;

/** Rank of the levels (Obliance restriction.service.ts): none < sensitive < restricted. */
export const RESTRICTION_LEVEL_RANK: Readonly<Record<RestrictionLevel, number>> = { none: 0, sensitive: 1, restricted: 2 };

export const RESTRICTION_LEVELS: readonly RestrictionLevel[] = ['none', 'sensitive', 'restricted'];
export const RESTRICTION_VIAS: readonly RestrictionVia[] = ['all', 'keys', 'panel'];

/** The stricter of two levels. */
export function maxRestrictionLevel(a: RestrictionLevel, b: RestrictionLevel): RestrictionLevel {
  return RESTRICTION_LEVEL_RANK[b] > RESTRICTION_LEVEL_RANK[a] ? b : a;
}

export type RestrictionCategory =
  | 'sites' | 'releases' | 'files' | 'databases' | 'domains' | 'mail' | 'cron' | 'keys' | 'tenant' | 'platform';

export const RESTRICTION_CATEGORIES: readonly RestrictionCategory[] = [
  'sites', 'releases', 'files', 'databases', 'domains', 'mail', 'cron', 'keys', 'tenant', 'platform',
];

/** What the scope of an action targets ('none': tenant / platform action, the scope is ignored). */
export type RestrictionScopable = 'site' | 'account' | 'none';
export type RestrictionSurface = 'panel' | 'keys';

export interface RestrictableActionDef {
  key: string;
  category: RestrictionCategory;
  /**
   * Right an approver must hold on the target: a hosting need
   * (services/hosting/access.ts HostingNeed) for an account / site action,
   * the staff capability (permission set) for a staffOnly one ('platform':
   * platform admins only).
   */
  need: string;
  /** Second right an approver must also hold (mail.dns_fix: mail.manage + dns.manage). */
  alsoNeed?: string;
  scopable: RestrictionScopable;
  /** Where the gate point exists: the panel (session) and / or the access keys (REST v1, MCP). */
  surfaces: readonly RestrictionSurface[];
  /** Staff only: never a client among the approvers. */
  staffOnly?: boolean;
  /** Platform action: read from the master tenant's map only, approved by another platform admin. */
  platform?: boolean;
  /** The action may carry a secret (password, secret env value): only its HMAC is ever kept. */
  secret?: boolean;
}

const P: readonly RestrictionSurface[] = ['panel'];
const K: readonly RestrictionSurface[] = ['keys'];
const PK: readonly RestrictionSurface[] = ['panel', 'keys'];

/** Catalogue of the restrictable actions (spec §2). Labels: i18n restrictions.actions.<key>. */
export const RESTRICTABLE_ACTIONS: readonly RestrictableActionDef[] = [
  // ── Sites and accounts ──
  // Immutable application installer: creates a site, a database, its variables, and publishes.
  { key: 'app.install', category: 'sites', need: 'sites.manage', alsoNeed: 'databases.manage', scopable: 'account', surfaces: PK },
  { key: 'site.delete', category: 'sites', need: 'sites.manage', scopable: 'site', surfaces: PK },
  // A Docker application deleted (containers, networks, volumes unless kept): panel and keys (scope apps.manage, migration 049).
  { key: 'app.delete', category: 'sites', need: 'apps.manage', scopable: 'account', surfaces: PK },
  // A command run in a container of a Docker application through a key (scope apps.exec, exec_in_app): open by
  // default (never in DEFAULT_RESTRICTIONS), the tenant's admin may protect it. Its stdin and env are secrets
  // (only their HMAC enters the request); the panel's console is interactive and not gated.
  { key: 'app.exec', category: 'sites', need: 'apps.console', scopable: 'account', surfaces: K, secret: true },
  { key: 'site.stop', category: 'sites', need: 'sites.manage', scopable: 'site', surfaces: P },
  { key: 'site.publish_mode_change', category: 'sites', need: 'releases.approve', scopable: 'site', surfaces: PK },
  { key: 'site.data_path_remove', category: 'sites', need: 'sites.manage', scopable: 'site', surfaces: PK },
  { key: 'site.runtime_remove', category: 'sites', need: 'sites.manage', scopable: 'site', surfaces: PK },
  { key: 'site.env_write', category: 'sites', need: 'sites.manage', scopable: 'site', surfaces: PK, secret: true },
  { key: 'account.suspend', category: 'sites', need: 'accounts.manage', scopable: 'account', surfaces: P, staffOnly: true },
  { key: 'account.delete', category: 'sites', need: 'accounts.manage', scopable: 'account', surfaces: P, staffOnly: true },
  { key: 'account.contain', category: 'sites', need: 'accounts.manage', scopable: 'account', surfaces: P, staffOnly: true },
  { key: 'account.contain_lift', category: 'sites', need: 'accounts.manage', scopable: 'account', surfaces: P, staffOnly: true },
  // Customer logins of an account: staff (accounts.manage) or a client holding users.manage on it (the
  // service enforces the anti-escalation rules); approved by the staff only. Carries a password (add, password).
  { key: 'account.client_users', category: 'sites', need: 'accounts.manage', scopable: 'account', surfaces: P, staffOnly: true, secret: true },
  { key: 'account.sftp_credentials', category: 'sites', need: 'files.manage', scopable: 'account', surfaces: P, secret: true },
  // ── Releases, windows, backups ──
  { key: 'release.publish', category: 'releases', need: 'releases.publish', scopable: 'site', surfaces: PK },
  { key: 'release.publish_override_rollback', category: 'releases', need: 'releases.publish', scopable: 'site', surfaces: PK },
  { key: 'release.rollback', category: 'releases', need: 'releases.publish', scopable: 'site', surfaces: PK },
  { key: 'release.approve_override_scan', category: 'releases', need: 'sites.manage', scopable: 'site', surfaces: P, staffOnly: true },
  { key: 'release.restore_to_staging', category: 'releases', need: 'files.manage', scopable: 'site', surfaces: PK },
  { key: 'window.reject_db_restore', category: 'releases', need: 'databases.manage', scopable: 'site', surfaces: P },
  { key: 'backup.restore', category: 'releases', need: 'files.manage', scopable: 'account', surfaces: P },
  { key: 'backup.disable', category: 'releases', need: 'accounts.manage', scopable: 'account', surfaces: P, staffOnly: true },
  { key: 'snapshot.restore', category: 'releases', need: 'databases.manage', scopable: 'site', surfaces: P },
  { key: 'snapshot.delete', category: 'releases', need: 'databases.manage', scopable: 'site', surfaces: P },
  // ── Files ──
  { key: 'files.delete', category: 'files', need: 'files.manage', scopable: 'account', surfaces: PK },
  { key: 'files.write', category: 'files', need: 'files.manage', scopable: 'account', surfaces: PK },
  // ── Databases ──
  { key: 'db.instance_drop', category: 'databases', need: 'databases.manage', scopable: 'account', surfaces: PK },
  { key: 'db.external_access', category: 'databases', need: 'databases.manage', scopable: 'account', surfaces: P },
  { key: 'db.drop', category: 'databases', need: 'databases.manage', scopable: 'account', surfaces: PK },
  { key: 'db.import', category: 'databases', need: 'databases.manage', scopable: 'account', surfaces: PK },
  { key: 'db.user_password_reset', category: 'databases', need: 'databases.manage', scopable: 'account', surfaces: PK, secret: true },
  { key: 'db.user_delete', category: 'databases', need: 'databases.manage', scopable: 'account', surfaces: PK },
  { key: 'db.user_grants', category: 'databases', need: 'databases.manage', scopable: 'account', surfaces: PK },
  { key: 'db.query_write', category: 'databases', need: 'databases.manage', scopable: 'account', surfaces: PK },
  // Keys too: query_database write:true running a DROP / an UPDATE is that action (sqlClass.ts).
  { key: 'db.ddl', category: 'databases', need: 'databases.manage', scopable: 'account', surfaces: PK },
  { key: 'db.rows_write', category: 'databases', need: 'databases.manage', scopable: 'account', surfaces: PK },
  { key: 'db.dump', category: 'databases', need: 'databases.manage', scopable: 'account', surfaces: K },
  // Opening phpMyAdmin / Adminer (SSO session = an SQL user with ALL on the account's databases of the
  // instance): everything the matrix protects elsewhere (drop, DDL, rows…) is one click away in there,
  // so the opening itself is protectable. Panel only: no key surface opens an admin session.
  // Open by default (never in DEFAULT_RESTRICTIONS).
  { key: 'db.admin_open', category: 'databases', need: 'databases.manage', scopable: 'account', surfaces: P },
  // Databases ↔ sites (migration 030): owner site set / changed / removed, sharing with a site. Target: the site.
  { key: 'db.attach', category: 'databases', need: 'databases.manage', scopable: 'site', surfaces: PK },
  { key: 'db.share', category: 'databases', need: 'databases.manage', scopable: 'site', surfaces: PK },
  // ── Domains, DNS, proxy, firewall ──
  { key: 'domain.delete', category: 'domains', need: 'domains.manage', scopable: 'account', surfaces: P },
  { key: 'domain.route_change', category: 'domains', need: 'domains.manage', scopable: 'account', surfaces: PK },
  { key: 'subdomain.remove', category: 'domains', need: 'domains.manage', scopable: 'account', surfaces: K },
  { key: 'dns.zone_delete', category: 'domains', need: 'dns.manage', scopable: 'account', surfaces: P },
  { key: 'dns.zone_reset', category: 'domains', need: 'dns.manage', scopable: 'account', surfaces: P },
  { key: 'dns.template_apply', category: 'domains', need: 'dns.manage', scopable: 'account', surfaces: P },
  // Migration 038: restoring a revision of the zone (panel, or a key with dns.write: free records only). Gated with
  // dns.record_write / dns.record_delete as well when it adds / removes records (the strictest of them).
  { key: 'dns.zone_restore', category: 'domains', need: 'dns.manage', scopable: 'account', surfaces: PK },
  // A record created / changed (panel, or an access key with dns.write: free records only); deleting one apart.
  { key: 'dns.record_write', category: 'domains', need: 'dns.manage', scopable: 'account', surfaces: PK },
  { key: 'dns.record_delete', category: 'domains', need: 'dns.manage', scopable: 'account', surfaces: PK },
  { key: 'mail.dns_fix', category: 'domains', need: 'mail.manage', alsoNeed: 'dns.manage', scopable: 'account', surfaces: P },
  // Keys too (scope proxy.manage, migration 049): delete_proxy_host asks the key's owner by default.
  { key: 'proxy.host_delete', category: 'domains', need: 'proxy.manage', scopable: 'account', surfaces: PK },
  // Migration 032: a deploy that opens a port on the Internet (new published binding of an app / stack). Keys too
  // (scope apps.manage): deploy_app / redeploy_app / update_app gate the new ports as the panel's Deploy does.
  // Open by default (never in DEFAULT_RESTRICTIONS): the deploy job enforces it on every surface (deployments.ts),
  // so a default would also hold the panel's git / automatic deploys.
  { key: 'app.port_publish', category: 'domains', need: 'apps.manage', scopable: 'account', surfaces: PK },
  { key: 'firewall.mode_change', category: 'domains', need: 'files.manage', scopable: 'account', surfaces: P },
  { key: 'firewall.rules_write', category: 'domains', need: 'files.manage', scopable: 'account', surfaces: P },
  // ── Mail ──
  { key: 'mail.domain_delete', category: 'mail', need: 'mail.manage', scopable: 'account', surfaces: P },
  { key: 'mail.mailbox_delete', category: 'mail', need: 'mail.manage', scopable: 'account', surfaces: PK },
  { key: 'mail.mailbox_password', category: 'mail', need: 'mail.manage', scopable: 'account', surfaces: PK, secret: true },
  { key: 'mail.dkim_rotate', category: 'mail', need: 'mail.manage', scopable: 'account', surfaces: P },
  // « Se connecter à Mint » (O4a): a manual app password (device password) of a mailbox. The secret is generated by the
  // server and shown once to the requester. Open by default (never in DEFAULT_RESTRICTIONS).
  { key: 'mail.device_create', category: 'mail', need: 'mail.manage', scopable: 'account', surfaces: P, secret: true },
  // Where a mailbox's mail goes: forwarding (on / off / targets) and inbox rules (a rule may forward,
  // redirect or delete). Panel only (the mailbox owner's own webmail changes are bounded by
  // settings mail.ownerExternalForwarding instead). Open by default (never in DEFAULT_RESTRICTIONS).
  { key: 'mail.mailbox_forwarding', category: 'mail', need: 'mail.manage', scopable: 'account', surfaces: P },
  { key: 'mail.mailbox_rules', category: 'mail', need: 'mail.manage', scopable: 'account', surfaces: P },
  // ── Cron, previews ──
  { key: 'cron.write', category: 'cron', need: 'sites.manage', scopable: 'site', surfaces: PK },
  { key: 'cron.delete', category: 'cron', need: 'sites.manage', scopable: 'site', surfaces: PK },
  { key: 'cron.run', category: 'cron', need: 'sites.manage', scopable: 'site', surfaces: PK },
  { key: 'preview.db_clone', category: 'cron', need: 'databases.manage', scopable: 'site', surfaces: PK },
  { key: 'preview.share_link_with_db', category: 'cron', need: 'sites.manage', scopable: 'site', surfaces: PK },
  // ── Access keys and connectors ──
  { key: 'apikey.create', category: 'keys', need: 'sites.manage', scopable: 'account', surfaces: P },
  { key: 'apikey.widen', category: 'keys', need: 'sites.manage', scopable: 'account', surfaces: P },
  { key: 'connector.authorize', category: 'keys', need: 'sites.manage', scopable: 'account', surfaces: P },
  { key: 'apikey.revoke', category: 'keys', need: 'sites.manage', scopable: 'account', surfaces: P },
  { key: 'connector.rotate', category: 'keys', need: 'sites.manage', scopable: 'account', surfaces: P, secret: true },
  // ── Tenant and users (staff) ──
  { key: 'restrictions.manage', category: 'tenant', need: 'settings', scopable: 'none', surfaces: P, staffOnly: true },
  { key: 'user.create', category: 'tenant', need: 'users.manage', scopable: 'none', surfaces: P, staffOnly: true, secret: true },
  { key: 'user.update', category: 'tenant', need: 'users.manage', scopable: 'none', surfaces: P, staffOnly: true },
  { key: 'user.delete', category: 'tenant', need: 'users.manage', scopable: 'none', surfaces: P, staffOnly: true },
  { key: 'user.password_reset', category: 'tenant', need: 'users.manage', scopable: 'none', surfaces: P, staffOnly: true, secret: true },
  { key: 'user.2fa_reset', category: 'tenant', need: 'users.manage', scopable: 'none', surfaces: P, staffOnly: true },
  { key: 'user.tenants_set', category: 'tenant', need: 'users.manage', scopable: 'none', surfaces: P, staffOnly: true },
  // ── Platform (master tenant's map only) ──
  { key: 'platform.tenant_delete', category: 'platform', need: 'platform', scopable: 'none', surfaces: P, staffOnly: true, platform: true },
  { key: 'platform.permission_sets', category: 'platform', need: 'platform', scopable: 'none', surfaces: P, staffOnly: true, platform: true },
  { key: 'platform.hosting_settings', category: 'platform', need: 'platform', scopable: 'none', surfaces: P, staffOnly: true, platform: true },
  { key: 'platform.app_config', category: 'platform', need: 'platform', scopable: 'none', surfaces: P, staffOnly: true, platform: true, secret: true },
  { key: 'platform.key_security', category: 'platform', need: 'platform', scopable: 'none', surfaces: P, staffOnly: true, platform: true },
  { key: 'platform.ban_lift', category: 'platform', need: 'platform', scopable: 'none', surfaces: P, staffOnly: true, platform: true },
  { key: 'platform.update_apply', category: 'platform', need: 'platform', scopable: 'none', surfaces: P, staffOnly: true, platform: true },
  { key: 'platform.migration_cutover', category: 'platform', need: 'platform', scopable: 'none', surfaces: P, staffOnly: true, platform: true },
  { key: 'platform.backup_destinations', category: 'platform', need: 'platform', scopable: 'none', surfaces: P, staffOnly: true, platform: true, secret: true },
  // Migration 032: public ports of the shared IP handed to an account; dedicated IPs (declare, delete, assign, takeover, SNAT).
  { key: 'platform.port_allocation', category: 'platform', need: 'platform', scopable: 'none', surfaces: P, staffOnly: true, platform: true },
  { key: 'platform.public_ips', category: 'platform', need: 'platform', scopable: 'none', surfaces: P, staffOnly: true, platform: true },
] as const;

export type RestrictableActionKey = string;

const ACTION_INDEX: ReadonlyMap<string, RestrictableActionDef> = new Map(RESTRICTABLE_ACTIONS.map((a) => [a.key, a]));

/** Catalogue entry of an action key, or null. */
export function restrictableAction(key: string): RestrictableActionDef | null {
  return ACTION_INDEX.get(key) ?? null;
}

/** An action key of the matrix: forward-compatible, never an arbitrary field name (Obliance isActionKey). */
export function isActionKey(key: string): boolean {
  return typeof key === 'string' && key.length <= 100 && /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/.test(key);
}

/**
 * Defaults seeded into every tenant whose map is empty (migration 027) and
 * into every new tenant: 2FA on the destructive actions only (deletions);
 * everything else, writing to a database included, stays open until the
 * tenant's admin sets it in the matrix. 'none' is never stored.
 */
export const DEFAULT_RESTRICTIONS: Readonly<RestrictionMap> = {
  'site.delete': { level: 'sensitive', scope: { mode: 'all' }, via: 'all' },
  'account.delete': { level: 'sensitive', scope: { mode: 'all' }, via: 'all' },
  'snapshot.delete': { level: 'sensitive', scope: { mode: 'all' }, via: 'all' },
  'db.instance_drop': { level: 'sensitive', scope: { mode: 'all' }, via: 'all' },
  'db.drop': { level: 'sensitive', scope: { mode: 'all' }, via: 'all' },
  'domain.delete': { level: 'sensitive', scope: { mode: 'all' }, via: 'all' },
  'dns.zone_delete': { level: 'sensitive', scope: { mode: 'all' }, via: 'all' },
  // Existing tenants get it from migration 035.
  'dns.record_delete': { level: 'sensitive', scope: { mode: 'all' }, via: 'all' },
  'mail.domain_delete': { level: 'sensitive', scope: { mode: 'all' }, via: 'all' },
  'mail.mailbox_delete': { level: 'sensitive', scope: { mode: 'all' }, via: 'all' },
  // A key that resets a mailbox password can read the mailbox: second factor
  // from the keys only (migration 048), the panel stays open by default.
  'mail.mailbox_password': { level: 'sensitive', scope: { mode: 'all' }, via: 'keys' },
  // Deleting a Docker application or a proxy host through a key: the key's owner confirms (migration 049);
  // the panel keeps its own confirmation (typing the name) and stays open by default.
  'app.delete': { level: 'sensitive', scope: { mode: 'all' }, via: 'keys' },
  'proxy.host_delete': { level: 'sensitive', scope: { mode: 'all' }, via: 'keys' },
  'user.delete': { level: 'sensitive', scope: { mode: 'all' }, via: 'all' },
  'platform.tenant_delete': { level: 'sensitive', scope: { mode: 'all' }, via: 'all' },
};

/** Defaults a tenant map is seeded with: the master keeps the platform entries, the others never get them. */
export function defaultRestrictionsFor(tenantIsMaster: boolean): RestrictionMap {
  const out: RestrictionMap = {};
  for (const [k, v] of Object.entries(DEFAULT_RESTRICTIONS)) {
    if (!tenantIsMaster && restrictableAction(k)?.platform) continue;
    out[k] = { level: v.level, scope: { ...v.scope }, via: v.via };
  }
  return out;
}

// ── API ──────────────────────────────────────────────────────────────────────

/** GET /api/restrictions */
export interface RestrictionsView {
  map: RestrictionMap;
  floor: RestrictionFloor;
  /** Catalogue entries this viewer can edit (platform ones on the master tenant for a platform admin only). */
  actions: RestrictableActionDef[];
  /** The viewer is a platform admin on the master tenant: platform actions and floor editable. */
  canEditPlatform: boolean;
  pendingTtlMinutes: number;
  stats: {
    /** Active members of the tenant (staff) and client logins of its accounts without any second factor. */
    withoutTotp: { staff: number; clients: number };
  };
}

/** PUT /api/restrictions */
export interface RestrictionsUpdate {
  map: Record<string, RestrictionEntry | Exclude<RestrictionLevel, 'none'>>;
}

/** PUT /api/restrictions/floor (platform admin on the master tenant). */
export interface RestrictionsFloorUpdate {
  floor: RestrictionFloor;
}

// ── Pending actions (confirmations / approvals) ──────────────────────────────

export type PendingActionStatus = 'pending' | 'approved' | 'denied' | 'cancelled' | 'expired' | 'consumed';
export type PendingActionKind = 'confirm' | 'approve';
export type PendingActionVia = 'panel' | 'key' | 'connector' | 'personal';
export type PendingActionDecidedVia = 'totp' | 'second_person';

export const PENDING_ACTION_STATUSES: readonly PendingActionStatus[] = ['pending', 'approved', 'denied', 'cancelled', 'expired', 'consumed'];

/** Machine codes of the gate's refusals (AppError.code). */
export const PENDING_ACTION_CODES = [
  'twoFactorRequired', 'approvalRequired', 'twoFactorNotEnrolled', 'noEligibleApprover', 'approvalMismatch',
  'notEligibleApprover', 'tooManyPendingActions', 'stepUpLocked', 'restrictionsLockout',
] as const;
export type PendingActionCode = typeof PENDING_ACTION_CODES[number];

/** Default lifetime of a pending request, and of an approved one before it is consumed (minutes). */
export const PENDING_ACTION_TTL_MINUTES = 30;
export const PENDING_ACTION_CONSUME_MINUTES = 15;
/** Resolved requests kept this long, then purged. */
export const PENDING_ACTION_RETENTION_DAYS = 90;
/** "Trust this IP" window of a panel step-up (sensitive actions only, never keys). */
export const ACTION_TRUSTED_IP_HOURS = 24;

/** Header of a panel / REST re-submission naming its approval (optional: the HMAC finds it). */
export const PENDING_ACTION_HEADER = 'X-Oblimint-Approval';

/** Message given to the agent (428) — French, as asked by the owner. */
export const PENDING_ACTION_USER_MESSAGE_FR = 'Autoriser l\'action avec un 2FA téléphone ou un code via l\'interface';
export const PENDING_ACTION_USER_MESSAGE_EN = 'Authorise the action with a phone 2FA or a code in the panel';

export interface PendingActionUserRef {
  id: number;
  username: string;
  displayName: string | null;
}

export interface PendingAction {
  id: number;
  tenantId: number;
  accountId: number | null;
  siteId: number | null;
  action: string;
  level: Exclude<RestrictionLevel, 'none'>;
  kind: PendingActionKind;
  status: PendingActionStatus;
  via: PendingActionVia;
  requestedBy: PendingActionUserRef | null;
  apiKey: { id: number; name: string } | null;
  /** Personal token (via 'personal') the request came through. */
  personalToken?: { id: number; name: string } | null;
  requestIp: string | null;
  userAgent: string | null;
  /** Parameters shown to the decider (secret-named fields masked; secrets never stored). */
  params: Record<string, unknown>;
  /** French text of what will run. */
  description: string;
  decidedBy: PendingActionUserRef | null;
  decidedAt: string | null;
  decidedVia: PendingActionDecidedVia | null;
  reason: string | null;
  executionError: string | null;
  expiresAt: string;
  consumeBy: string | null;
  consumedAt: string | null;
  createdAt: string;
  /** What the viewer may do on it. */
  can: { confirm: boolean; approve: boolean; deny: boolean; cancel: boolean };
}

export type PendingActionTab = 'todo' | 'mine' | 'history';

/** GET /api/pending-actions?tab= */
/** Several decisions with one code (POST /pending-actions/decide-many). */
export interface PendingActionBatchResult {
  /** Requests confirmed / approved by this call. */
  decided: PendingAction[];
  /** Requests left as they were, with the error code each one gave (notFound, pendingActionExpired, notRequester…). */
  skipped: Array<{ id: number; code: string }>;
}

/** Most requests decided by one call. */
export const PENDING_ACTION_BATCH_MAX = 100;

export interface PendingActionList {
  items: PendingAction[];
  /** Requests waiting for this viewer (confirmations + approvals he may give). */
  todoCount: number;
}

/** 202 of a panel request at the restricted level. */
export interface PendingApprovalResponse {
  status: 'pendingApproval';
  pendingActionId: number;
  expiresAt: string;
  description: string;
}

/** details of the 428 given to an access key / connector. */
export interface PendingActionRequiredDetails {
  pendingActionId: number;
  status: PendingActionStatus;
  level: Exclude<RestrictionLevel, 'none'>;
  action: string;
  description: string;
  expiresAt: string;
  approveUrl: string;
  userMessage: string;
  next: string;
}

/** Socket events (rooms user:<id> of the requester and of the deciders). */
export const PendingActionSocketEvents = {
  /** { tenantId, pendingAction: { id, status, action, level, kind } } */
  UPDATED: 'PENDING_ACTION_UPDATED',
} as const;
