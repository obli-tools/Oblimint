import { useTranslation } from 'react-i18next';
import { Cpu, HardDrive, MemoryStick } from 'lucide-react';
import { useAuthStore } from '@/store/authStore';
import { useIsMasterTenant } from '@/hooks/useIsMasterTenant';
import { useHostMetrics } from '@/components/usage/HostResources';
import { useByteFormat } from '@/components/usage/usageUi';
import { cn } from '@/utils/cn';

/** < 70 % nominal, 70–90 % heads up, ≥ 90 % critical (same bands as Oblihub). */
function bandOf(pct: number | null): { fill: string; text: string; ring: string; crit: boolean } {
  if (pct == null) return { fill: 'bg-text-muted/40', text: 'text-text-muted', ring: 'ring-text-muted/20', crit: false };
  if (pct >= 90) return { fill: 'bg-status-down', text: 'text-status-down', ring: 'ring-status-down/40', crit: true };
  if (pct >= 70) return { fill: 'bg-status-pending', text: 'text-status-pending', ring: 'ring-status-pending/40', crit: false };
  return { fill: 'bg-status-up', text: 'text-status-up', ring: 'ring-status-up/20', crit: false };
}

function Bar({ icon: Icon, pct, tooltip }: { icon: typeof Cpu; pct: number | null; tooltip: string }) {
  const c = bandOf(pct);
  return (
    <div title={tooltip} className={cn('flex items-center gap-1.5 rounded-md bg-bg-hover px-2 py-1 ring-1', c.ring, c.crit && 'animate-pulse')}>
      <Icon size={12} className={c.text} />
      <div className="flex flex-col leading-tight">
        <span className={cn('text-[11px] font-semibold', c.text)}>{pct == null ? '—' : `${Math.round(pct)}%`}</span>
        <div className="h-1 w-10 overflow-hidden rounded-full bg-bg-tertiary">
          <div className={cn('h-full transition-all', c.fill)} style={{ width: `${Math.min(100, Math.max(0, pct ?? 0))}%` }} />
        </div>
      </div>
    </div>
  );
}

const pctOf = (used: number, total: number): number | null => (total > 0 ? (used / total) * 100 : null);

/**
 * Topbar widget (Oblihub DNA): CPU / RAM / data disk of the platform node, platform admin in the
 * master tenant only (the same rule as the dashboard's host cards). Full numbers in the tooltips.
 */
export function HostStatsIndicator() {
  const { t } = useTranslation();
  const bytes = useByteFormat();
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin' && s.user?.kind !== 'client');
  const isMaster = useIsMasterTenant();
  const m = useHostMetrics(isAdmin && isMaster);
  if (!isAdmin || !isMaster || !m) return null;
  const { cpu, memory, disk } = m;
  const memPct = pctOf(memory.usedBytes, memory.totalBytes);
  const diskPct = disk ? pctOf(disk.usedBytes, disk.totalBytes) : null;
  return (
    <div className="hidden items-center gap-1.5 md:flex">
      <Bar
        icon={Cpu}
        pct={cpu.percent}
        tooltip={`${t('hostResources.cpu') || 'Processor'} — ${Math.round(cpu.percent)} %\n${t('hostResources.cpuSub', { cores: cpu.cores, load: cpu.load.join(' / '), defaultValue: '{{cores}} cores · load {{load}}' })}`}
      />
      <Bar
        icon={MemoryStick}
        pct={memPct}
        tooltip={`${t('hostResources.memory') || 'Memory'} — ${bytes(memory.usedBytes)}\n${t('hostResources.ofTotal', { total: bytes(memory.totalBytes), pct: Math.round(memPct ?? 0), defaultValue: '{{pct}} % of {{total}}' })}`}
      />
      <Bar
        icon={HardDrive}
        pct={diskPct}
        tooltip={disk
          ? `${t('hostResources.disk') || 'Data disk'} (${disk.path}) — ${bytes(disk.usedBytes)}\n${t('hostResources.diskSub', { total: bytes(disk.totalBytes), pct: Math.round(diskPct ?? 0), free: bytes(disk.availableBytes), defaultValue: '{{pct}} % of {{total}} · {{free}} free' })}`
          : (t('hostResources.disk') || 'Data disk')}
      />
    </div>
  );
}
