'use client';

/**
 * SCADA › Ground Monitoring — the Groundwater Monitor V2 dashboard, a self-contained static page
 * in public/ground-monitoring/index.html, embedded in the authenticated SCADA shell.
 *
 * The iframe is same-origin: /ground-monitoring/* is the only path allowed to be framed
 * (X-Frame-Options SAMEORIGIN + frame-ancestors 'self'; every other path stays DENY), see
 * next.config.js and vercel.json. The dashboard keeps its own MQTT / Google Sheets connections;
 * nothing here talks to it.
 */
import { useState } from 'react';
import { Droplets, ExternalLink, Loader2 } from 'lucide-react';
import { MainLayout } from '@/components/MainLayout';
import { RoleGuard } from '@/components/RoleGuard';

const GROUND_MONITORING_SRC = '/ground-monitoring/index.html';

function GroundMonitoringView() {
  const [loaded, setLoaded] = useState(false);
  return (
    <div className="flex flex-col h-full min-h-[36rem] gap-3 px-4 py-4 md:py-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-xl sm:text-2xl font-bold text-foreground">
            <Droplets className="w-5 h-5 text-brand-600 dark:text-brand-400" aria-hidden="true" /> Ground Monitoring
          </h1>
          <p className="text-sm text-muted-foreground mt-0.5">Groundwater Monitor V2 — groundwater level, field calibration and reports.</p>
        </div>
        <a
          href={GROUND_MONITORING_SRC}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-xl border border-border/50 bg-card/80 hover:border-brand-500/40 transition-colors"
        >
          <ExternalLink className="w-4 h-4" aria-hidden="true" /> Open Fullscreen / New Tab
        </a>
      </header>
      <div className="relative flex-1 min-h-0 rounded-2xl border border-border/50 bg-white overflow-hidden shadow-sm">
        {!loaded && (
          <div className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-slate-500" role="status">
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Loading Ground Monitoring…
          </div>
        )}
        <iframe
          src={GROUND_MONITORING_SRC}
          title="Ground Monitoring"
          onLoad={() => setLoaded(true)}
          referrerPolicy="same-origin"
          className="absolute inset-0 w-full h-full border-0"
        />
      </div>
    </div>
  );
}

export default function GroundMonitoringPage() {
  return (
    <MainLayout>
      <RoleGuard permission="scada" subpage="ground_monitoring" showDenied>
        <GroundMonitoringView />
      </RoleGuard>
    </MainLayout>
  );
}
