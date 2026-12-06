import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import * as OTPAuth from 'otpauth';

// ─────────────────────────────────────────────────────────────────────────────
// Personal tokens (obp_…) against the real panel app (createApp: middlewares,
// synthetic session, every router) on a real PostgreSQL: PTOKEN_TEST_DATABASE_URL
// (default: the harness on port 55460; skipped when nothing listens). Covers:
// verification (revoked, expired, inactive user, address), no cookie / no
// session row, the clamp (selected capabilities, platform administration not
// ticked, mode 'all' following a right removed later), read-only, the deny
// list, the workspace header, protected actions (pending action of the token,
// consumed once approved), the audit, the MCP toolset (initialize, whoami,
// list_api_endpoints, get_api_doc, api_request through the loopback) and the
// profile routes (fresh second factor, secret shown once, revoke).
// ─────────────────────────────────────────────────────────────────────────────

const DB_URL = process.env.PTOKEN_TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:55460/postgres';

function reachable(url: string): Promise<boolean> {
  const u = new URL(url);
  return new Promise((resolve) => {
    const s = net.connect({ host: u.hostname, port: Number(u.port || 5432) });
    const done = (ok: boolean) => { s.destroy(); resolve(ok); };
    s.setTimeout(1500, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

type Reply = { status: number; body: string; json: any; cookies: string[] }; // eslint-disable-line @typescript-eslint/no-explicit-any

function send(port: number, method: string, urlPath: string, opts: { cookie?: string; body?: unknown; bearer?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
    if (payload !== undefined) { headers['content-type'] = 'application/json'; headers['content-length'] = String(Buffer.byteLength(payload)); }
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers, agent: false }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json: Reply['json'] = null;
        try { json = JSON.parse(data); } catch { /* not JSON */ }
        const sc = res.headers['set-cookie'];
        resolve({ status: res.statusCode ?? 0, body: data, json, cookies: Array.isArray(sc) ? sc : sc ? [sc] : [] });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

test('personal tokens: authentication, clamp, deny list, protected actions, MCP, profile', { timeout: 300_000 }, async (t: TestContext) => {
  if (!(await reachable(DB_URL))) {
    t.skip(`no PostgreSQL at ${DB_URL}`);
    return;
  }
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oblimint-ptoken-test-'));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  process.env.DATABASE_URL = DB_URL;
  process.env.OBLIMINT_WORKERS = 'off';
  process.env.OBLIMINT_P4B_WORKERS = 'off';
  process.env.OBLIMINT_DATA_DIR = dataRoot;
  process.env.SESSION_SECRET ||= 'ptoken-test-secret-0123456789abcdef';

  const { db } = await import('../../db');
  const { createApp } = await import('../../app');
  const { hashPassword } = await import('../../utils/crypto');
  const { twoFactorService } = await import('../twoFactor.service');
  const { restrictionService } = await import('../restrictions/restriction.service');
  const { personalTokensService } = await import('./personalTokens.service');
  const { setPanelLoopback } = await import('./mcp');
  const { forgetTwoFactorPolicy, forgetSessionUser } = await import('../../middleware/sessionUserGuard');
  const { SESSION_COOKIE_NAME } = await import('../../config');

  await db.migrate.latest();
  await db('app_config').insert({ key: 'force_2fa', value: 'false' }).onConflict('key').merge();
  forgetTwoFactorPolicy();

  // ── fixtures ──
  const suffix = Date.now().toString(36);
  const idOf = (r: unknown) => Number((r as { id?: number }).id ?? r);
  const tenant = async (n: string) => idOf((await db('tenants').insert({ name: `PT ${n} ${suffix}`, slug: `pt-${n}-${suffix}` }).returning('id'))[0]);
  const tA = await tenant('a');
  const tB = await tenant('b');
  const password = 'Ptoken-Test-Password-42';
  const pwHash = await hashPassword(password);
  const secrets = new Map<number, string>();
  const mkUser = async (name: string, o: { role?: string; kind?: string; totp?: boolean; tenants?: Array<[number, string]> } = {}) => {
    const secret = o.totp ? twoFactorService.generateTotpSecret(name).secret : null;
    const id = idOf((await db('users').insert({
      username: `${name}-${suffix}`, kind: o.kind ?? 'staff', role: o.role ?? 'user', is_active: true, password_hash: pwHash,
      ...(secret ? { totp_enabled: true, totp_secret: secret } : {}),
    }).returning('id'))[0]);
    if (secret) secrets.set(id, secret);
    for (const [tid, role] of o.tenants ?? []) await db('user_tenants').insert({ user_id: id, tenant_id: tid, role });
    return id;
  };
  const padm = await mkUser('ptadmin', { role: 'admin', totp: true, tenants: [[tA, 'user']] });
  const sa = await mkUser('ptstaff', { totp: true, tenants: [[tA, 'admin']] });
  const nofactor = await mkUser('ptnofactor', { tenants: [[tA, 'user']] });
  const victim1 = await mkUser('ptvictim1', { tenants: [[tA, 'user']] });
  const victim2 = await mkUser('ptvictim2', { tenants: [[tA, 'user']] });
  const localNode = (await db('nodes').where({ is_local: true }).first('id')) as { id: number } | undefined;
  const nodeId = localNode?.id ?? idOf((await db('nodes').insert({ name: `n-${suffix}`, is_local: true }).returning('id'))[0]);
  const mkAccount = async (tenantId: number, name: string) => {
    const planId = idOf((await db('plans').insert({ tenant_id: tenantId, name: `p-${name}-${suffix}`, limits: JSON.stringify({}) }).returning('id'))[0]);
    const uid = 20000 + Math.floor(Math.random() * 30000);
    return idOf((await db('hosting_accounts').insert({
      tenant_id: tenantId, node_id: nodeId, plan_id: planId, username: `${name}${suffix}`.slice(0, 30), uid, gid: uid, status: 'active', filesrv_mode: 'off',
    }).returning('id'))[0]);
  };
  const acme = await mkAccount(tA, 'pta');
  const bAcct = await mkAccount(tB, 'ptb');
  const cu = await mkUser('ptclient', { kind: 'client', tenants: [[tA, 'client']] });
  await db('account_users').insert({ user_id: cu, account_id: acme, capabilities: JSON.stringify(['sites.manage', 'files.manage']) });
  await restrictionService.setMap(tA, {} as never);

  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  setPanelLoopback({ port, tls: false });
  t.after(async () => {
    setPanelLoopback(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await restrictionService.setMap(tA, {} as never);
    await db.destroy();
  });

  const fakeReq = (userId: number) => ({ session: { userId, currentTenantId: tA }, tenantId: tA, headers: {}, get: () => undefined, protocol: 'http', socket: { remoteAddress: '127.0.0.1' } }) as never;
  const mint = async (userId: number, body: Record<string, unknown>) => (await personalTokensService.create(fakeReq(userId), userId, { name: 'test', rights: { mode: 'all' }, ...body } as never)).secret;
  const as = (tok: string, method: string, p: string, body?: unknown, headers?: Record<string, string>) => send(port, method, p, { bearer: tok, body, headers });

  let rpcId = 0;
  const mcp = (tok: string, method: string, params?: unknown) => send(port, 'POST', '/mcp', { bearer: tok, body: { jsonrpc: '2.0', id: ++rpcId, method, params } });
  const toolText = async (tok: string, name: string, args: unknown) => {
    const r = await mcp(tok, 'tools/call', { name, arguments: args });
    assert.equal(r.status, 200, r.body);
    return { text: String(r.json.result.content[0].text), isError: r.json.result.isError === true };
  };

  await t.test('a token authenticates without any cookie nor session row', async () => {
    const tok = await mint(sa, {});
    const sessionsBefore = Number(((await db('session').count({ n: '*' }))[0] as { n: string }).n);
    const r = await as(tok, 'GET', '/api/accounts');
    assert.equal(r.status, 200, r.body);
    assert.ok(r.json.data.some((a: { id: number }) => a.id === acme), 'the account of the workspace');
    assert.equal(r.cookies.length, 0, 'no Set-Cookie');
    const sessionsAfter = Number(((await db('session').count({ n: '*' }))[0] as { n: string }).n);
    assert.equal(sessionsAfter, sessionsBefore, 'nothing written to the session store');
  });

  await t.test('verification: unknown, revoked, expired, inactive user, address, force_2fa', async () => {
    assert.equal((await as(`obp_999999_${'A'.repeat(43)}`, 'GET', '/api/accounts')).status, 401);
    assert.equal((await as('obp_garbage', 'GET', '/api/accounts')).status, 401);
    const revoked = await mint(sa, {});
    const rid = Number(revoked.split('_')[1]);
    await personalTokensService.revoke(fakeReq(sa), sa, sa, rid);
    const r1 = await as(revoked, 'GET', '/api/accounts');
    assert.equal(r1.status, 401);
    assert.equal(r1.json.code, 'invalidToken');
    assert.equal(r1.json.details.reason, 'revoked');
    const expired = await mint(sa, {});
    await db('personal_tokens').where({ id: Number(expired.split('_')[1]) }).update({ expires_at: new Date(Date.now() - 1000) });
    assert.equal((await as(expired, 'GET', '/api/accounts')).json.details.reason, 'expired');
    const ipTok = await mint(sa, { allowedIps: ['198.51.100.0/24'] });
    assert.equal((await as(ipTok, 'GET', '/api/accounts')).json.details.reason, 'ipNotAllowed');
    const okIp = await mint(sa, { allowedIps: ['127.0.0.1'] });
    assert.equal((await as(okIp, 'GET', '/api/accounts')).status, 200);
    const vtok = await mint(victim1, {});
    assert.equal((await as(vtok, 'GET', '/api/accounts')).status, 200);
    await db('users').where({ id: victim1 }).update({ is_active: false });
    forgetSessionUser(victim1);
    assert.equal((await as(vtok, 'GET', '/api/accounts')).json.details.reason, 'ownerInactive');
    await db('users').where({ id: victim1 }).update({ is_active: true });
    // force_2fa: a local account without a second factor gets nothing through a token.
    const nf = await mint(nofactor, {});
    assert.equal((await as(nf, 'GET', '/api/accounts')).status, 200);
    await db('app_config').where({ key: 'force_2fa' }).update({ value: 'true' });
    forgetTwoFactorPolicy();
    assert.equal((await as(nf, 'GET', '/api/accounts')).json.details.reason, 'ownerInactive');
    await db('app_config').where({ key: 'force_2fa' }).update({ value: 'false' });
    forgetTwoFactorPolicy();
  });

  await t.test('the deny list answers tokenForbidden even to a platform admin with every right', async () => {
    const tok = await mint(padm, {});
    for (const [m, p, body] of [
      ['GET', '/api/auth/me'], ['GET', '/api/profile'], ['PUT', '/api/profile/password', { currentPassword: 'x', newPassword: 'y' }],
      ['POST', '/api/profile/personal-tokens', { name: 'x', rights: { mode: 'all' } }], ['POST', `/api/accounts/${acme}/api-keys`, { name: 'k', scopes: [] }],
      ['PUT', `/api/users/${victim2}/password`, { password: 'Another-Password-77' }], ['DELETE', `/api/users/${victim2}/2fa`],
      ['POST', '/api/tenant/switch', { tenantId: tB }], ['PUT', '/api/admin/config/force_2fa', { value: 'false' }],
      ['PUT', '/api/restrictions', {}], ['GET', '/api/v1/sites'],
    ] as Array<[string, string, unknown?]>) {
      const r = await as(tok, m, p, body);
      assert.equal(r.status, 403, `${m} ${p}: ${r.body}`);
      assert.equal(r.json?.code, 'tokenForbidden', `${m} ${p}`);
    }
    // A case variant is no API path: it reaches no route (the token is not even looked at).
    assert.equal((await as(tok, 'GET', '/API/profile')).status === 200, false);
    assert.equal(await db('api_keys').where({ account_id: acme }).first('id'), undefined, 'no key created');
  });

  await t.test('read-only: only GET / HEAD', async () => {
    const tok = await mint(sa, { readOnly: true });
    assert.equal((await as(tok, 'GET', '/api/users')).status, 200);
    const r = await as(tok, 'DELETE', `/api/users/${victim2}`);
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'tokenReadOnly');
    assert.ok(await db('users').where({ id: victim2 }).first('id'), 'not deleted');
  });

  await t.test('clamp: selected capabilities; platform admin without the platform administration', async () => {
    const narrow = await mint(sa, { rights: { mode: 'selected', caps: ['overview.read'], platformAdmin: false } });
    assert.equal((await as(narrow, 'GET', '/api/accounts')).status, 200, 'overview.read reads');
    assert.equal((await as(narrow, 'GET', '/api/users')).status, 403, 'users.manage not ticked');
    // A right the user does not hold cannot be given.
    await assert.rejects(() => mint(cu, { rights: { mode: 'selected', caps: ['dns.manage'], platformAdmin: false } }), /capabilityNotHeld|do not hold/);
    await assert.rejects(() => mint(sa, { rights: { mode: 'selected', caps: ['overview.read'], platformAdmin: true } }), /platform administrator/);

    const full = await mint(padm, {});
    const src = await as(full, 'GET', '/api/system/migration/sources');
    assert.equal(src.status, 200, src.body);
    const clamped = await mint(padm, { rights: { mode: 'selected', caps: ['overview.read', 'accounts.manage'], platformAdmin: false } });
    const r = await as(clamped, 'GET', '/api/system/migration/sources');
    assert.equal(r.status, 403, r.body);
    // Without the platform administration the admin is a member like another: his workspace only, never the god view.
    const accts = await as(clamped, 'GET', '/api/accounts');
    assert.equal(accts.status, 200, accts.body);
    assert.ok(!accts.json.data.some((a: { id: number }) => a.id === bAcct), 'no account of another workspace');
    assert.equal((await as(clamped, 'GET', '/api/accounts', undefined, { 'X-Oblimint-Tenant': String(tB) })).json.code, 'tokenTenantForbidden');
    assert.equal((await as(clamped, 'GET', '/api/users')).status, 403, 'his membership has no users.manage, the admin bypass is gone');
    // The platform admin with the administration ticked reaches another workspace by header (id or slug).
    const other = await as(full, 'GET', '/api/accounts', undefined, { 'X-Oblimint-Tenant': `pt-b-${suffix}` });
    assert.equal(other.status, 200, other.body);
    assert.ok(other.json.data.some((a: { id: number }) => a.id === bAcct));
  });

  await t.test('a client login: his accounts only, capabilities clamped', async () => {
    const tok = await mint(cu, { rights: { mode: 'selected', caps: ['files.manage'], platformAdmin: false } });
    const r = await as(tok, 'GET', '/api/accounts');
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json.data.map((a: { id: number }) => a.id), [acme]);
    assert.equal((await as(tok, 'GET', '/api/users')).status, 403);
  });

  await t.test('workspace scope: a header outside the token is refused', async () => {
    const tok = await mint(padm, { tenantScope: 'selected', tenantIds: [tA] });
    assert.equal((await as(tok, 'GET', '/api/accounts')).status, 200, 'default: the first selected workspace');
    const r = await as(tok, 'GET', '/api/accounts', undefined, { 'X-Oblimint-Tenant': String(tB) });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'tokenTenantForbidden');
    await assert.rejects(() => mint(sa, { tenantScope: 'selected', tenantIds: [tB] }), /not one of yours/);
  });

  await t.test("mode 'all' follows a right removed later", async () => {
    const tok = await mint(sa, {});
    assert.equal((await as(tok, 'GET', '/api/users')).status, 200);
    await db('user_tenants').where({ user_id: sa, tenant_id: tA }).update({ role: 'user' });
    try {
      assert.equal((await as(tok, 'GET', '/api/users')).status, 403);
    } finally {
      await db('user_tenants').where({ user_id: sa, tenant_id: tA }).update({ role: 'admin' });
    }
  });

  await t.test('protected action: a pending action of the token, consumed once confirmed; writes audited with the token', async () => {
    const tok = await mint(sa, { name: 'migration-agent' } as never);
    const tokId = Number(tok.split('_')[1]);
    // Free: runs, audited under the user with the token's name.
    const del = await as(tok, 'DELETE', `/api/users/${victim1}`);
    assert.equal(del.status, 200, del.body);
    const audit = await db('audit_logs').where({ user_id: sa, action: 'user.deleted' }).orderBy('id', 'desc').first('details') as { details: any } | undefined; // eslint-disable-line @typescript-eslint/no-explicit-any
    const det = typeof audit?.details === 'string' ? JSON.parse(audit.details) : audit?.details;
    assert.equal(det?.personalToken?.id, tokId, JSON.stringify(det));
    // Protected: 428 with the pending action, never a code prompt.
    await restrictionService.setMap(tA, { 'user.delete': 'sensitive' } as never);
    const r = await as(tok, 'DELETE', `/api/users/${victim2}`);
    assert.equal(r.status, 428, r.body);
    assert.equal(r.json.code, 'twoFactorRequired');
    const pid = Number(r.json.details.pendingActionId);
    const row = await db('pending_actions').where({ id: pid }).first() as { via: string; personal_token_id: number; requested_by: number; kind: string };
    assert.equal(row.via, 'personal');
    assert.equal(Number(row.personal_token_id), tokId);
    assert.equal(Number(row.requested_by), sa);
    assert.equal(row.kind, 'confirm');
    // A token never confirms its own request.
    assert.equal((await as(tok, 'POST', `/api/pending-actions/${pid}/confirm`)).json.code, 'tokenForbidden');
    // The same request again finds the same pending action.
    assert.equal((await as(tok, 'DELETE', `/api/users/${victim2}`)).json.details.pendingActionId, pid);
    // MCP: the token follows its own request.
    const g = await mcp(tok, 'tools/call', { name: 'get_pending_action', arguments: { id: pid } });
    assert.match(g.json.result.content[0].text, /"status": "pending"/);
    // Confirmed by the human (simulated): the same request runs once.
    await db('pending_actions').where({ id: pid }).update({ status: 'approved', decided_by: sa, decided_at: new Date(), decided_via: 'totp', consume_by: new Date(Date.now() + 600_000) });
    const again = await as(tok, 'DELETE', `/api/users/${victim2}`);
    assert.equal(again.status, 200, again.body);
    assert.equal((await db('pending_actions').where({ id: pid }).first('status') as { status: string }).status, 'consumed');
    await restrictionService.setMap(tA, {} as never);
  });

  await t.test('MCP: initialize, tools, whoami, catalogue, doc, api_request through the loopback', async () => {
    const tok = await mint(padm, {});
    const init = await mcp(tok, 'initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.status, 200, init.body);
    assert.match(init.json.result.instructions, new RegExp(`ptadmin-${suffix}`));
    assert.match(init.json.result.instructions, /whoami/);
    const list = await mcp(tok, 'tools/list');
    const names = list.json.result.tools.map((x: { name: string }) => x.name);
    for (const n of ['whoami', 'get_guide', 'list_api_endpoints', 'get_api_doc', 'api_request', 'get_pending_action', 'wait_for_pending_action']) assert.ok(names.includes(n), n);

    const who = JSON.parse((await toolText(tok, 'whoami', {})).text);
    assert.equal(who.platformAdmin, true);
    assert.equal(who.user.id, padm);
    assert.ok(who.accounts.some((a: { id: number }) => a.id === bAcct), 'the god view lists every account');

    const cat = JSON.parse((await toolText(tok, 'list_api_endpoints', { prefix: '/api/system/migration' })).text);
    assert.ok(cat.total > 10, JSON.stringify(cat).slice(0, 300));
    assert.ok(cat.endpoints.some((e: { method: string; path: string; file: string }) => e.method === 'POST' && e.path === '/api/system/migration/plans/:id/runs' && e.file === 'migrationRuns.routes'),
      JSON.stringify(cat.endpoints.slice(0, 5)));
    const denied = JSON.parse((await toolText(tok, 'list_api_endpoints', { prefix: '/api/profile' })).text);
    assert.equal(denied.total, 0, 'the profile is never listed');
    const keys = JSON.parse((await toolText(tok, 'list_api_endpoints', { text: 'api-keys' })).text);
    assert.ok(keys.endpoints.every((e: { method: string }) => e.method === 'GET'), 'only the reads of the access keys');
    const auth = JSON.parse((await toolText(tok, 'list_api_endpoints', { prefix: '/api/auth' })).text);
    assert.equal(auth.total, 0);

    const doc = JSON.parse((await toolText(tok, 'get_api_doc', { file: 'migrationRuns.routes' })).text);
    assert.match(doc.doc, /POST\s+\/plans\/:id\/runs/);

    const ok = JSON.parse((await toolText(tok, 'api_request', { method: 'GET', path: '/api/accounts', tenant: tB })).text);
    assert.equal(ok.status, 200, JSON.stringify(ok).slice(0, 300));
    assert.ok(ok.data.data.some((a: { id: number }) => a.id === bAcct));
    const forbidden = await toolText(tok, 'api_request', { method: 'GET', path: '/api/profile' });
    assert.equal(forbidden.isError, true);
    assert.match(forbidden.text, /tokenForbidden/);
    const v1 = await toolText(tok, 'api_request', { method: 'GET', path: '/api/v1/sites' });
    assert.equal(v1.isError, true);
    const guide = await toolText(tok, 'get_guide', {});
    assert.match(guide.text, /\/api\/system\/migration/);

    // A read-only token: the loopback call is refused before it leaves.
    const ro = await mint(padm, { readOnly: true });
    const w = await toolText(ro, 'api_request', { method: 'DELETE', path: `/api/users/${victim2}` });
    assert.equal(w.isError, true);
    assert.match(w.text, /tokenReadOnly/);
    // An account key is still served by the keys' MCP (an obk_ never reaches this toolset).
    const k = await send(port, 'POST', '/mcp', { bearer: `obk_1_${'A'.repeat(43)}`, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    assert.equal(k.status, 401);
  });

  // ── profile routes (session) ──
  const cookieOf = (r: Reply) => r.cookies.map((c) => c.split(';')[0]).find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
  const totpNow = async (userId: number) => {
    await db('users').where({ id: userId }).update({ totp_last_step: null });
    return new OTPAuth.TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secrets.get(userId) as string) }).generate();
  };
  const signIn = async (userId: number, username: string) => {
    const r = await send(port, 'POST', '/api/auth/login', { body: { username, password } });
    assert.equal(r.status, 200, r.body);
    let cookie = cookieOf(r);
    if (r.json?.data?.requires2fa) {
      const v = await send(port, 'POST', '/api/profile/2fa/verify', { cookie, body: { code: await totpNow(userId), method: 'totp' } });
      assert.equal(v.status, 200, v.body);
      cookie = cookieOf(v) ?? cookie;
    }
    assert.ok(cookie);
    return cookie as string;
  };

  await t.test('profile: options, creation with a fresh second factor, secret once, revoke', async () => {
    const cookie = await signIn(sa, `ptstaff-${suffix}`);
    const opts = await send(port, 'GET', '/api/profile/personal-tokens/options', { cookie });
    assert.equal(opts.status, 200, opts.body);
    assert.ok(opts.json.data.capabilities.includes('users.manage'));
    assert.equal(opts.json.data.platformAdmin, false);
    const body = { name: 'from-profile', rights: { mode: 'all' }, expiresInDays: 7 };
    const noCode = await send(port, 'POST', '/api/profile/personal-tokens', { cookie, body });
    assert.equal(noCode.status, 401, noCode.body);
    assert.equal(noCode.json.twoFactorRequired, true);
    const created = await send(port, 'POST', '/api/profile/personal-tokens', { cookie, body: { ...body, twoFactorCode: await totpNow(sa) } });
    assert.equal(created.status, 201, created.body);
    const secret = created.json.data.secret as string;
    assert.match(secret, /^obp_\d+_[A-Za-z0-9_-]{43}$/);
    const listed = await send(port, 'GET', '/api/profile/personal-tokens', { cookie });
    assert.ok(!listed.body.includes(secret), 'the secret is never shown again');
    assert.ok(listed.json.data.some((x: { id: number; prefix: string }) => x.id === created.json.data.token.id && secret.startsWith(x.prefix)));
    assert.ok(await db('audit_logs').where({ user_id: sa, action: 'personalToken.create' }).first('id'));
    assert.equal((await as(secret, 'GET', '/api/accounts')).status, 200);
    const rev = await send(port, 'DELETE', `/api/profile/personal-tokens/${created.json.data.token.id}`, { cookie });
    assert.equal(rev.status, 200, rev.body);
    assert.equal((await as(secret, 'GET', '/api/accounts')).status, 401);

    // No second factor at all: refused (never created).
    const nfCookie = await signIn(nofactor, `ptnofactor-${suffix}`);
    const nf = await send(port, 'POST', '/api/profile/personal-tokens', { cookie: nfCookie, body });
    assert.equal(nf.status, 403, nf.body);
    assert.equal(nf.json.code, 'twoFactorNotEnrolled');

    // The platform admin sees and revokes another user's token.
    const tok = await mint(sa, { name: 'seen-by-admin' } as never);
    const aCookie = await signIn(padm, `ptadmin-${suffix}`);
    const sw = await send(port, 'POST', '/api/tenant/switch', { cookie: aCookie, body: { tenantId: 1 } });
    assert.equal(sw.status, 200, sw.body);
    const seen = await send(port, 'GET', `/api/users/${sa}/personal-tokens`, { cookie: aCookie });
    assert.equal(seen.status, 200, seen.body);
    const target = seen.json.data.find((x: { name: string; active: boolean }) => x.name === 'seen-by-admin' && x.active);
    assert.ok(target);
    assert.equal((await send(port, 'DELETE', `/api/users/${sa}/personal-tokens/${target.id}`, { cookie: aCookie })).status, 200);
    assert.equal((await as(tok, 'GET', '/api/accounts')).status, 401);
    // …and a user who is not a platform admin cannot.
    const saCookie = await signIn(sa, `ptstaff-${suffix}`);
    assert.equal((await send(port, 'GET', `/api/users/${padm}/personal-tokens`, { cookie: saCookie })).status, 403);
  });

  await t.test('at most 10 live tokens per user', async () => {
    const u = await mkUser('ptmany', { tenants: [[tA, 'user']] });
    for (let i = 0; i < 10; i++) await mint(u, {});
    await assert.rejects(() => mint(u, {}), /At most 10/);
  });
});
