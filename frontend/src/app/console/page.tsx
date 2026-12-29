'use client';

import { useEffect, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import {
  LayoutGrid, Plus, Radio, Wifi, Activity, Cpu,
  Loader2, Clock, LayoutDashboard, Copy, Search, ArrowUpDown,
} from 'lucide-react';
import { MainLayout } from '@/components/MainLayout';
import { RoleGuard } from '@/components/RoleGuard';
import { Button } from '@/components/ui/button';
import { RootState, AppDispatch } from '@/store/store';
import { fetchDashboards, fetchTemplates, duplicateDashboard } from '@/store/slices/consoleSlice';
import type { ConsoleDashboard, DeviceType } from '@/store/slices/consoleSlice';
import { CreateDashboardModal } from '@/components/console/CreateDashboardModal';
import { fetchManifolds } from '@/store/slices/manifoldSlice';

const DEVICE_TYPE_ICONS: Record<DeviceType, React.ElementType> = {
  ttn:      Radio,
  wifi:     Wifi,
  manifold: Activity,
  mqtt:     Cpu,
};

const DEVICE_TYPE_COLORS: Record<DeviceType, string> = {
  ttn:      'text-purple-400 bg-purple-500/10 border-purple-500/20',
  wifi:     'text-blue-400   bg-blue-500/10   border-blue-500/20',
  manifold: 'text-cyan-400   bg-cyan-500/10   border-cyan-500/20',
  mqtt:     'text-emerald-400 bg-emerald-500/10 border-emerald-500/20',
};

function DashboardCard({ dashboard }: { dashboard: ConsoleDashboard }) {
  const router = useRouter();
  const dispatch = useDispatch<AppDispatch>();
  const Icon = DEVICE_TYPE_ICONS[dashboard.deviceRef.deviceType] ?? LayoutDashboard;
  const colorCls = DEVICE_TYPE_COLORS[dashboard.deviceRef.deviceType] ?? '';
  const open = () => router.push(`/console/${dashboard._id}`);

  // A card that navigates, with its own Duplicate button inside: a focusable container, not a
  // <button> (a <button> may not contain another one). Keys act only when the card itself has focus.
  return (
    <motion.div
      role="link"
      tabIndex={0}
      aria-label={`Open dashboard ${dashboard.name}`}
      whileHover={{ y: -2 }}
      onClick={open}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
      }}
      className="surface-card text-left cursor-pointer rounded-xl border border-border/40 bg-card/60 backdrop-blur-sm p-4 space-y-3 hover:border-border/70 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <div className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
            style={{ background: `${dashboard.color ?? '#00e5ff'}18`, border: `1px solid ${dashboard.color ?? '#00e5ff'}30` }}>
            <LayoutGrid className="h-4.5 w-4.5" style={{ color: dashboard.color ?? '#00e5ff' }} />
          </div>
          <div className="min-w-0">
            <p className="font-semibold text-sm truncate">{dashboard.name}</p>
            {dashboard.description && (
              <p className="text-xs text-muted-foreground truncate">{dashboard.description}</p>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={e => { e.stopPropagation(); dispatch(duplicateDashboard(dashboard._id)); }}
          className="p-1 rounded-lg text-muted-foreground/40 hover:text-muted-foreground hover:bg-secondary/50 transition-colors shrink-0"
          title="Duplicate dashboard"
          aria-label={`Duplicate dashboard ${dashboard.name}`}
        >
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <span className={`inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full border ${colorCls}`}>
          <Icon className="h-3 w-3" />
          {dashboard.deviceRef.deviceType.toUpperCase()}
        </span>
        {dashboard.deviceRef.deviceName && (
          <span className="text-[10px] text-muted-foreground/60 truncate max-w-[120px]">{dashboard.deviceRef.deviceName}</span>
        )}
      </div>
      <div className="flex items-center justify-between text-[10px] text-muted-foreground/50">
        <span>{dashboard.widgets.length} widget{dashboard.widgets.length !== 1 ? 's' : ''}</span>
        <span className="flex items-center gap-1">
          <Clock className="h-3 w-3" />
          {new Date(dashboard.updatedAt).toLocaleDateString()}
        </span>
      </div>
    </motion.div>
  );
}

export default function ConsolePage() {
  const dispatch = useDispatch<AppDispatch>();
  const dashboards = useSelector((s: RootState) => s.console.dashboards);
  const loading    = useSelector((s: RootState) => s.console.loading);
  const [showCreate, setShowCreate] = useState(false);
  const [search, setSearch] = useState('');
  const [sortMode, setSortMode] = useState<'date' | 'name'>('date');

  useEffect(() => {
    dispatch(fetchDashboards());
    dispatch(fetchTemplates());
    dispatch(fetchManifolds({}));
  }, [dispatch]);

  const filtered = dashboards
    .filter(d =>
      d.name.toLowerCase().includes(search.toLowerCase()) ||
      (d.description ?? '').toLowerCase().includes(search.toLowerCase())
    )
    .sort((a, b) =>
      sortMode === 'name'
        ? a.name.localeCompare(b.name)
        : new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    );

  return (
    <MainLayout>
      <RoleGuard permission="console">
        <div className="container max-w-7xl px-4 py-6 sm:py-8 space-y-6">

          {/* Header */}
          <motion.div initial={{ opacity: 0, y: -10 }} animate={{ opacity: 1, y: 0 }} className="flex items-center justify-between gap-4 flex-wrap">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <LayoutGrid className="h-5 w-5" style={{ color: '#00e5ff' }} />
                <h1 className="text-2xl font-bold">Console</h1>
              </div>
              <p className="text-sm text-muted-foreground">Blynk-style dashboards — real-time device monitoring &amp; control</p>
            </div>
            <Button onClick={() => setShowCreate(true)} className="btn-primary bg-brand-500 hover:bg-brand-600 text-white gap-2">
              <Plus className="h-4 w-4" /> New Dashboard
            </Button>
          </motion.div>

          {/* Search + sort bar */}
          {!loading && dashboards.length > 0 && (
            <div className="flex items-center gap-3 flex-wrap">
              <div className="relative flex-1 min-w-[180px]">
                <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground/50 pointer-events-none" />
                <input
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  placeholder="Search dashboards…"
                  className="w-full h-8 pl-8 pr-3 rounded-lg border border-border/50 bg-secondary/20 text-sm focus:outline-none focus:ring-1 focus:ring-brand-500/40"
                />
              </div>
              <button
                onClick={() => setSortMode(m => m === 'date' ? 'name' : 'date')}
                className="flex items-center gap-1.5 h-8 px-3 rounded-lg border border-border/50 bg-secondary/20 text-xs text-muted-foreground hover:text-foreground transition-colors shrink-0"
              >
                <ArrowUpDown className="h-3 w-3" />
                {sortMode === 'date' ? 'Newest first' : 'A–Z'}
              </button>
              <span className="text-xs text-muted-foreground/50 shrink-0">
                {filtered.length} dashboard{filtered.length !== 1 ? 's' : ''}
              </span>
            </div>
          )}

          {/* Grid */}
          {loading ? (
            <div className="flex items-center justify-center py-20 gap-2 text-muted-foreground">
              <Loader2 className="h-5 w-5 animate-spin" /> Loading dashboards…
            </div>
          ) : dashboards.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-24 gap-4 text-center">
              <div className="w-16 h-16 rounded-2xl bg-brand-500/10 border border-brand-500/20 flex items-center justify-center">
                <LayoutGrid className="h-7 w-7 text-brand-400" />
              </div>
              <div className="space-y-1">
                <p className="font-semibold">No dashboards yet</p>
                <p className="text-sm text-muted-foreground">Create your first dashboard to start monitoring devices in real-time</p>
              </div>
              <Button onClick={() => setShowCreate(true)} className="btn-primary bg-brand-500 hover:bg-brand-600 text-white gap-2 mt-2">
                <Plus className="h-4 w-4" /> Create Dashboard
              </Button>
            </div>
          ) : filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-24 gap-3">
              <p className="text-muted-foreground text-sm">No dashboards match your search.</p>
              <button onClick={() => setSearch('')} className="text-xs text-brand-400 hover:underline">
                Clear search
              </button>
            </div>
          ) : (
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }}
              className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
              {filtered.map(d => <DashboardCard key={d._id} dashboard={d} />)}
            </motion.div>
          )}
        </div>

        {showCreate && <CreateDashboardModal onClose={() => setShowCreate(false)} />}
      </RoleGuard>
    </MainLayout>
  );
}
