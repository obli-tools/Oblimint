import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import { AlertTriangle, Bot, Check, Copy, Plus, Trash2 } from 'lucide-react';
import type { PersonalToken, PersonalTokenCreate, PersonalTokenCreated, PersonalTokenOptions } from '@oblimint/shared';
import { PERSONAL_TOKEN_DEFAULT_EXPIRY_DAYS, personalTokenSnippets } from '@oblimint/shared';
import { personalTokensApi } from '@/api/personalTokens.api';
import { apiErrorMessage, isStepUpHandled } from '@/api/client';
import { Button } from '@/components/common/Button';
import { IconButton } from '@/components/common/IconButton';
import { Modal } from '@/components/common/Modal';
import { Pill } from '@/components/common/Pill';
import { ToggleSwitch } from '@/components/common/ToggleSwitch';
import { useConfirm } from '@/components/common/ConfirmDialog';
import { copyText } from '@/utils/clipboard';
import { cn } from '@/utils/cn';

// Personal access tokens (obp_…): a token acts as the user on the whole panel API and on /mcp, for an AI
// agent driving a migration. Created here with a fresh second factor; the secret is shown once.

const inputCls = 'w-full rounded-md bg-bg-tertiary px-3 py-2 text-sm text-text-primary focus:outline-none focus:ring-1 focus:ring-accent';
const labelCls = 'block text-sm font-medium text-text-secondary';

function fmtDate(iso: string | null, lang: string): string {
  if (!iso) return '—';
  try { return new Date(iso).toLocaleString(lang); } catch { return iso; }
}

function CopyBlock({ label, text }: { label: string; text: string }) {
  const { t } = useTranslation();
  const [done, setDone] = useState(false);
  return (
    <div>
      <div className="mb-1 text-[11px] font-mono uppercase tracking-[0.12em] text-text-muted">{label}</div>
      <div className="flex items-start gap-2 rounded-lg bg-bg-primary p-2.5">
        <code className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-[12px] text-text-primary">{text}</code>
        <IconButton size="sm" label={t('common.copy') || 'Copy'} icon={done ? <Check className="h-4 w-4 text-status-up" /> : <Copy className="h-4 w-4" />}
          onClick={() => { void copyText(text).then((ok) => { if (ok) { setDone(true); setTimeout(() => setDone(false), 1500); } }); }} />
      </div>
    </div>
  );
}

/** Short text of a token's rights. */
function useRightsLabel() {
  const { t } = useTranslation();
  return (tok: PersonalToken): string => {
    if (tok.rights.mode === 'all') return t('personalTokens.rightsAll') || 'All my rights';
    const n = tok.rights.caps.length;
    const base = t('personalTokens.rightsSelected', { count: n, defaultValue: '{{count}} right(s)' });
    return tok.rights.platformAdmin ? `${base} + ${t('personalTokens.platformAdminShort') || 'platform admin'}` : base;
  };
}

/** The list of tokens (profile: the user's own; users admin: someone else's). */
export function PersonalTokenTable({ tokens, onRevoke, busyId }: { tokens: PersonalToken[]; onRevoke: (tok: PersonalToken) => void; busyId: number | null }) {
  const { t, i18n } = useTranslation();
  const rightsLabel = useRightsLabel();
  if (!tokens.length) return <p className="text-xs text-text-muted">{t('personalTokens.none') || 'No personal token.'}</p>;
  return (
    <div className="divide-y divide-border rounded-md border border-border">
      {tokens.map((tok) => (
        <div key={tok.id} className={cn('flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm', !tok.active && 'opacity-60')}>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-text-primary">{tok.name}</span>
              <code className="font-mono text-[11px] text-text-muted">{tok.prefix}…</code>
              {tok.revokedAt ? <Pill tone="red">{t('personalTokens.revoked') || 'Revoked'}</Pill>
                : !tok.active ? <Pill tone="amber">{t('personalTokens.expired') || 'Expired'}</Pill> : null}
              <Pill tone="accent">{rightsLabel(tok)}</Pill>
              {tok.readOnly && <Pill>{t('personalTokens.readOnly') || 'Read-only'}</Pill>}
            </div>
            <div className="mt-0.5 text-[11px] text-text-muted">
              {tok.tenantScope === 'all'
                ? (t('personalTokens.allWorkspaces') || 'All my workspaces')
                : tok.tenantNames.map((n, i) => n ?? `#${tok.tenantIds[i]}`).join(', ')}
              {' · '}{t('personalTokens.expires') || 'Expires'} {tok.expiresAt ? fmtDate(tok.expiresAt, i18n.language) : (t('personalTokens.never') || 'never')}
              {' · '}{t('personalTokens.lastUse') || 'Last use'} {tok.lastUsedAt ? `${fmtDate(tok.lastUsedAt, i18n.language)}${tok.lastUsedIp ? ` (${tok.lastUsedIp})` : ''}` : (t('personalTokens.neverUsed') || 'never')}
              {tok.allowedIps.length > 0 && <>{' · '}{tok.allowedIps.join(', ')}</>}
            </div>
          </div>
          {!tok.revokedAt && (
            <Button size="sm" variant="ghost" loading={busyId === tok.id} onClick={() => onRevoke(tok)}>
              <Trash2 size={14} className="mr-1" />{t('personalTokens.revoke') || 'Revoke'}
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}

const EXPIRY_CHOICES: Array<number | null> = [7, 30, 90, null];

function CreateTokenModal({ options, onClose, onCreated }: { options: PersonalTokenOptions; onClose: () => void; onCreated: (c: PersonalTokenCreated) => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [mode, setMode] = useState<'all' | 'selected'>('all');
  const [caps, setCaps] = useState<string[]>([]);
  const [platformAdmin, setPlatformAdmin] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [tenantScope, setTenantScope] = useState<'all' | 'selected'>('all');
  const [tenantIds, setTenantIds] = useState<number[]>([]);
  const [expiry, setExpiry] = useState<number | null>(PERSONAL_TOKEN_DEFAULT_EXPIRY_DAYS);
  const [ips, setIps] = useState('');
  const [saving, setSaving] = useState(false);

  const toggle = <T,>(list: T[], v: T): T[] => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const ipList = ips.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  const valid = name.trim().length > 0
    && (mode === 'all' || caps.length > 0 || platformAdmin)
    && (tenantScope === 'all' || tenantIds.length > 0)
    && (!options.requireIp || ipList.length > 0);

  const submit = async () => {
    setSaving(true);
    try {
      const body: PersonalTokenCreate = {
        name: name.trim(),
        rights: mode === 'all' ? { mode: 'all' } : { mode: 'selected', caps, platformAdmin },
        readOnly, tenantScope, tenantIds: tenantScope === 'selected' ? tenantIds : [], allowedIps: ipList, expiresInDays: expiry,
      };
      onCreated(await personalTokensApi.create(body));
    } catch (err) {
      if (!isStepUpHandled(err)) toast.error(apiErrorMessage(err, t('personalTokens.createFailed') || 'The token could not be created'));
    } finally { setSaving(false); }
  };

  return (
    <Modal open onClose={onClose} size="lg" icon={<Bot className="h-4 w-4 text-accent" />}
      title={t('personalTokens.createTitle') || 'New personal token'}
      footer={(
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>{t('common.cancel') || 'Cancel'}</Button>
          <Button onClick={() => void submit()} loading={saving} disabled={!valid}>{t('personalTokens.create') || 'Create'}</Button>
        </div>
      )}>
      <div className="space-y-4">
        <p className="flex items-start gap-2 rounded-lg bg-amber-400/10 p-2.5 text-xs text-amber-400">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          {t('personalTokens.warning') || 'The token acts as you on the whole panel API. Give it only to an agent you trust, for the time of the job, and revoke it afterwards. Creating it asks your second factor.'}
        </p>
        <div className="space-y-1">
          <label className={labelCls}>{t('personalTokens.name') || 'Name'}</label>
          <input className={inputCls} value={name} maxLength={100} onChange={(e) => setName(e.target.value)}
            placeholder={t('personalTokens.namePlaceholder') || 'e.g. Migration of the old server'} />
        </div>

        <div className="space-y-2">
          <label className={labelCls}>{t('personalTokens.rights') || 'Rights'}</label>
          <label className="flex items-start gap-2 text-sm text-text-primary">
            <input type="radio" checked={mode === 'all'} onChange={() => setMode('all')} className="mt-1 accent-[var(--color-accent)]" />
            <span>{t('personalTokens.modeAll') || 'All my rights (follows my current rights)'}
              <span className="block text-[11px] text-text-muted">{t('personalTokens.modeAllHint') || 'Everything you can do in the panel, now and as your rights change.'}</span></span>
          </label>
          <label className="flex items-start gap-2 text-sm text-text-primary">
            <input type="radio" checked={mode === 'selected'} onChange={() => setMode('selected')} className="mt-1 accent-[var(--color-accent)]" />
            <span>{t('personalTokens.modeSelected') || 'Only the rights I tick'}</span>
          </label>
          {mode === 'selected' && (
            <div className="ml-6 space-y-1 rounded-md bg-bg-tertiary p-3">
              {options.platformAdmin && (
                <label className="flex items-center gap-2 text-sm font-medium text-accent">
                  <input type="checkbox" checked={platformAdmin} onChange={() => setPlatformAdmin(!platformAdmin)} />
                  {t('personalTokens.platformAdmin') || 'Platform administration'}
                </label>
              )}
              {options.capabilities.length === 0 && <p className="text-xs text-text-muted">{t('personalTokens.noCapabilities') || 'You hold no capability to give.'}</p>}
              <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                {options.capabilities.map((c) => (
                  <label key={c} className="flex items-center gap-2 text-xs text-text-primary">
                    <input type="checkbox" checked={caps.includes(c)} onChange={() => setCaps(toggle(caps, c))} />
                    <code className="font-mono">{c}</code>
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>

        <ToggleSwitch checked={readOnly} onChange={setReadOnly}
          label={t('personalTokens.readOnly') || 'Read-only'}
          description={t('personalTokens.readOnlyHint') || 'Only reads (GET): nothing can be changed with this token.'} />

        <div className="space-y-2">
          <label className={labelCls}>{t('personalTokens.workspaces') || 'Workspaces'}</label>
          <div className="flex gap-4 text-sm text-text-primary">
            <label className="flex items-center gap-2"><input type="radio" checked={tenantScope === 'all'} onChange={() => setTenantScope('all')} />{t('personalTokens.allWorkspaces') || 'All my workspaces'}</label>
            <label className="flex items-center gap-2"><input type="radio" checked={tenantScope === 'selected'} onChange={() => setTenantScope('selected')} />{t('personalTokens.someWorkspaces') || 'Only some'}</label>
          </div>
          {tenantScope === 'selected' && (
            <div className="max-h-40 space-y-1 overflow-y-auto rounded-md bg-bg-tertiary p-3">
              {options.tenants.map((tn) => (
                <label key={tn.id} className="flex items-center gap-2 text-xs text-text-primary">
                  <input type="checkbox" checked={tenantIds.includes(tn.id)} onChange={() => setTenantIds(toggle(tenantIds, tn.id))} />
                  {tn.name} <span className="font-mono text-text-muted">{tn.slug}</span>
                </label>
              ))}
              {options.platformAdmin && <p className="pt-1 text-[11px] text-text-muted">{t('personalTokens.masterHint') || 'The platform view (every workspace) needs the Default workspace.'}</p>}
            </div>
          )}
        </div>

        <div className="space-y-1">
          <label className={labelCls}>{t('personalTokens.expiry') || 'Expiry'}</label>
          <div className="flex flex-wrap gap-2">
            {EXPIRY_CHOICES.map((d) => (
              <button key={String(d)} type="button" onClick={() => setExpiry(d)}
                className={cn('rounded-md px-3 py-1 text-xs', expiry === d ? 'bg-accent/15 text-accent' : 'bg-bg-tertiary text-text-muted hover:text-text-primary')}>
                {d === null ? (t('personalTokens.never') || 'never') : t('personalTokens.days', { count: d, defaultValue: '{{count}} days' })}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-1">
          <label className={labelCls}>
            {t('personalTokens.allowedIps') || 'Allowed addresses'}{options.requireIp ? ' *' : ` (${t('personalTokens.optional') || 'optional'})`}
          </label>
          <input className={inputCls} value={ips} onChange={(e) => setIps(e.target.value)} placeholder="203.0.113.7, 2001:db8::/48" />
          <p className="text-[11px] text-text-muted">{options.requireIp
            ? (t('personalTokens.ipRequired') || 'The platform requires at least one address (IP or CIDR range).')
            : (t('personalTokens.ipHint') || 'IP or CIDR ranges, separated by commas. Empty: any address.')}</p>
        </div>
      </div>
    </Modal>
  );
}

function TokenCreatedModal({ created, onClose }: { created: PersonalTokenCreated; onClose: () => void }) {
  const { t } = useTranslation();
  const origin = created.panelOrigin || window.location.origin;
  const s = personalTokenSnippets(origin, created.secret);
  return (
    <Modal open onClose={onClose} size="lg" closeOnBackdrop={false} icon={<Bot className="h-4 w-4 text-accent" />}
      title={t('personalTokens.createdTitle', { name: created.token.name, defaultValue: 'Token "{{name}}" created' })}
      footer={<div className="flex justify-end"><Button onClick={onClose}>{t('personalTokens.savedIt') || 'I saved it'}</Button></div>}>
      <div className="space-y-4">
        <p className="flex items-start gap-2 rounded-lg bg-amber-400/10 p-2.5 text-xs text-amber-400">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          {t('personalTokens.shownOnce') || 'This token is shown only now: copy it somewhere safe. It cannot be displayed again (revoke it and create another one if lost).'}
        </p>
        <CopyBlock label={t('personalTokens.theToken') || 'Token'} text={created.secret} />
        <CopyBlock label="Claude Code (MCP)" text={s.claude} />
        <CopyBlock label="mcpServers (JSON)" text={s.json} />
        <CopyBlock label="curl" text={s.curl} />
        <p className="text-[11px] text-text-muted">
          {t('personalTokens.docHint') || 'The agent should call the whoami tool, then get_guide. Protected actions wait for your confirmation in the panel (Approvals). Every action is audited under your name with the token name.'}
        </p>
      </div>
    </Modal>
  );
}

/** Profile section: the user's personal tokens. */
export function PersonalTokensSection() {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [tokens, setTokens] = useState<PersonalToken[] | null>(null);
  const [options, setOptions] = useState<PersonalTokenOptions | null>(null);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<PersonalTokenCreated | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = useCallback(async () => {
    try { setTokens(await personalTokensApi.list()); } catch { setTokens([]); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const openCreate = async () => {
    try { setOptions(await personalTokensApi.options()); setCreating(true); } catch (err) { toast.error(apiErrorMessage(err, t('personalTokens.failed') || 'The request failed')); }
  };

  const revoke = async (tok: PersonalToken) => {
    const ok = await confirm({
      title: t('personalTokens.revokeTitle', { name: tok.name, defaultValue: 'Revoke "{{name}}"?' }),
      message: t('personalTokens.revokeMessage') || 'Every agent using it loses access at once. Its requests waiting for a decision are cancelled.',
      confirmLabel: t('personalTokens.revoke') || 'Revoke', danger: true,
    });
    if (!ok) return;
    setBusyId(tok.id);
    try { await personalTokensApi.revoke(tok.id); await load(); } catch (err) { toast.error(apiErrorMessage(err, t('personalTokens.failed') || 'The request failed')); } finally { setBusyId(null); }
  };

  const live = useMemo(() => (tokens ?? []).filter((x) => x.active).length, [tokens]);

  return (
    <div className="rounded-lg bg-bg-secondary p-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Bot size={18} className="text-accent" />
          <h2 className="text-sm font-semibold text-text-secondary uppercase tracking-wide">{t('personalTokens.title') || 'Personal tokens (AI agents)'}</h2>
        </div>
        <Button size="sm" onClick={() => void openCreate()}><Plus size={14} className="mr-1" />{t('personalTokens.new') || 'New token'}</Button>
      </div>
      <p className="text-xs text-text-muted">
        {t('personalTokens.intro') || 'A personal token lets an AI agent (Claude Code…) use the whole panel as you, through MCP or the API — for example to migrate a server end to end. Its rights never exceed yours.'}
        {' '}{t('personalTokens.liveCount', { count: live, defaultValue: '{{count}} active.' })}
      </p>
      {tokens === null ? null : <PersonalTokenTable tokens={tokens} onRevoke={(tok) => void revoke(tok)} busyId={busyId} />}
      {creating && options && (
        <CreateTokenModal options={options} onClose={() => setCreating(false)}
          onCreated={(c) => { setCreating(false); setCreated(c); void load(); }} />
      )}
      {created && <TokenCreatedModal created={created} onClose={() => setCreated(null)} />}
    </div>
  );
}

/** Users admin (platform administrator): another user's personal tokens. */
export function UserPersonalTokensModal({ userId, username, onClose }: { userId: number; username: string; onClose: () => void }) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [tokens, setTokens] = useState<PersonalToken[] | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const load = useCallback(async () => {
    try { setTokens(await personalTokensApi.listForUser(userId)); } catch (err) { toast.error(apiErrorMessage(err, t('personalTokens.failed') || 'The request failed')); setTokens([]); }
  }, [userId]);
  useEffect(() => { void load(); }, [load]);
  const revoke = async (tok: PersonalToken) => {
    const ok = await confirm({
      title: t('personalTokens.revokeTitle', { name: tok.name, defaultValue: 'Revoke "{{name}}"?' }),
      message: t('personalTokens.revokeMessage') || 'Every agent using it loses access at once. Its requests waiting for a decision are cancelled.',
      confirmLabel: t('personalTokens.revoke') || 'Revoke', danger: true,
    });
    if (!ok) return;
    setBusyId(tok.id);
    try { await personalTokensApi.revokeForUser(userId, tok.id); await load(); } catch (err) { toast.error(apiErrorMessage(err, t('personalTokens.failed') || 'The request failed')); } finally { setBusyId(null); }
  };
  return (
    <Modal open onClose={onClose} size="lg" icon={<Bot className="h-4 w-4 text-accent" />}
      title={t('personalTokens.userTitle', { username, defaultValue: 'Personal tokens of {{username}}' })}>
      {tokens === null ? null : <PersonalTokenTable tokens={tokens} onRevoke={(tok) => void revoke(tok)} busyId={busyId} />}
    </Modal>
  );
}
