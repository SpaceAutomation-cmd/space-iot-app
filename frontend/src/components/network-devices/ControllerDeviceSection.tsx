'use client';

/**
 * 4G I/O controllers on /devices: the caller's controllers (NetworkDevices with a controller
 * identity, as GET /api/network-devices returns them to users with the 4G Controllers module), each
 * with a link to its live page and, for admin roles, Delete. Registering opens the same
 * RegisterControllerModal as /scada/controllers; credentials, arming and channel maps stay there.
 */
import { memo, useMemo, useState } from 'react';
import Link from 'next/link';
import { Cpu, ExternalLink, Plus, Search, Trash2 } from 'lucide-react';
import type { NetworkDevice } from '@/store/slices/networkDeviceSlice';

const STATUS: Record<string, { label: string; cls: string }> = {
  online: { label: 'Online', cls: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 ring-emerald-500/30' },
  offline: { label: 'Offline', cls: 'bg-slate-500/10 text-slate-700 dark:text-slate-300 ring-slate-500/30' },
  error: { label: 'Error', cls: 'bg-red-500/10 text-red-700 dark:text-red-300 ring-red-500/30' },
  provisioning: { label: 'Provisioning', cls: 'bg-amber-500/10 text-amber-800 dark:text-amber-300 ring-amber-500/30' },
};

function ControllerDeviceSectionImpl({ devices, loading, canRegister, canDelete, onAdd, onDelete }: {
  devices: NetworkDevice[]; loading: boolean; canRegister: boolean; canDelete: boolean;
  onAdd: () => void; onDelete: (d: NetworkDevice) => void;
}) {
  const [search, setSearch] = useState('');
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? devices.filter((d) => `${d.name} ${d.controller?.assetId ?? ''} ${d.description ?? ''}`.toLowerCase().includes(q)) : devices;
  }, [devices, search]);

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row gap-3">
        <label className="relative flex-1">
          <span className="sr-only">Search controllers</span>
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" aria-hidden="true" />
          <input type="text" placeholder="Search controllers…" value={search} onChange={(e) => setSearch(e.target.value)} maxLength={64}
            className="w-full pl-9 pr-4 py-2 text-sm bg-card/80 border border-border/50 rounded-xl focus:border-brand-500/40 focus:ring-1 focus:ring-brand-500/20 outline-none" />
        </label>
        <Link href="/scada/controllers" className="inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium rounded-xl border border-border/50 bg-card/80 hover:border-brand-500/40">
          <ExternalLink className="w-4 h-4" aria-hidden="true" /> Registry &amp; credentials
        </Link>
        {canRegister && (
          <button type="button" onClick={onAdd}
            className="flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium bg-primary-gradient dark:bg-gradient-to-r dark:from-brand-500 dark:via-cyan-500 dark:to-brand-600 text-white rounded-xl hover:shadow-lg hover:shadow-brand-500/20 transition-all whitespace-nowrap">
            <Plus className="w-4 h-4" aria-hidden="true" /> Register controller
          </button>
        )}
      </div>

      {loading && devices.length === 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4" aria-busy="true">
          {[1, 2, 3].map((i) => <div key={i} className="h-32 bg-card/50 rounded-2xl border border-border/30 animate-pulse" />)}
        </div>
      ) : shown.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-border/60 bg-card/40 p-8 text-center">
          <Cpu className="w-8 h-8 mx-auto text-muted-foreground" aria-hidden="true" />
          <p className="mt-2 text-sm font-medium text-foreground">{devices.length ? 'No controller matches your search' : 'No 4G controllers yet'}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {devices.length ? 'Try another name or asset id.' : canRegister ? 'Register one to start monitoring its inputs and outputs.' : 'Ask an engineer or administrator to register your controllers.'}
          </p>
        </div>
      ) : (
        <ul className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {shown.map((d) => {
            const st = STATUS[d.status] ?? STATUS.offline;
            return (
              <li key={d._id} className="surface-card rounded-2xl border border-border/50 bg-card/70 p-4 flex flex-col gap-3 min-w-0">
                <div className="flex items-start gap-3 min-w-0">
                  <span className="grid place-items-center w-9 h-9 rounded-xl bg-emerald-500/10 border border-emerald-500/20 shrink-0" aria-hidden="true">
                    <Cpu className="w-4 h-4 text-emerald-500" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-foreground truncate">{d.name}</p>
                    <p className="text-xs text-muted-foreground font-mono truncate">{d.controller?.assetId ?? '4G I/O controller'}</p>
                  </div>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset ${st.cls}`}>{st.label}</span>
                </div>
                <p className="text-xs text-muted-foreground">
                  {d.lastSeen ? <>Last seen <time dateTime={d.lastSeen}>{new Date(d.lastSeen).toLocaleString()}</time></> : 'Never reported'}
                </p>
                <div className="flex gap-2 pt-2 border-t border-border/40 mt-auto">
                  <Link href={`/scada/controllers/${encodeURIComponent(d._id)}`}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 text-xs py-1.5 rounded-lg bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20 hover:bg-emerald-500/20 font-medium">
                    <ExternalLink className="w-3 h-3" aria-hidden="true" /> Open
                  </Link>
                  {canDelete && (
                    <button type="button" onClick={() => onDelete(d)} aria-label={`Delete ${d.name}`}
                      className="inline-flex items-center justify-center gap-1.5 text-xs px-3 py-1.5 rounded-lg border border-border/40 hover:bg-red-500/10 hover:text-red-500 hover:border-red-500/20 font-medium">
                      <Trash2 className="w-3 h-3" aria-hidden="true" /> Delete
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
export const ControllerDeviceSection = memo(ControllerDeviceSectionImpl);
