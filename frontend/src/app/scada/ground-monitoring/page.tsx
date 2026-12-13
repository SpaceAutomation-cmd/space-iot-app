'use client';

/**
 * SCADA › Ground Monitoring — the Groundwater Monitor V2 dashboard, a self-contained static page
 * in public/ground-monitoring/index.html, embedded in the authenticated SCADA shell.
 *
 * /ground-monitoring/* is the only path allowed to be framed (X-Frame-Options SAMEORIGIN +
 * frame-ancestors 'self'; every other path stays DENY), see next.config.js and vercel.json.
 *
 * GM-02: the dashboard runs in a sandbox WITHOUT allow-same-origin, both here (iframe sandbox) and when
 * opened in a new tab (CSP `sandbox` response header). It gets an opaque origin, so nothing it loads can
 * read this app's localStorage session tokens or call the API with them. Its own settings no longer
 * persist across reloads (its storage wrappers fall back to defaults). allow-modals keeps its
 * confirm()/alert() dialogs and printing working, allow-downloads its CSV export.
 *
 * GM-01: control commands to the public broker are off unless NEXT_PUBLIC_GROUND_MONITORING_CONTROLS
 * is 'true' (dev/demo), which adds ?controls=demo to the dashboard URL.
 */
import { useState } from 'react';
import { Droplets, ExternalLink, Loader2 } from 'lucide-react';
import { MainLayout } from '@/components/MainLayout';
import { RoleGuard } from '@/components/RoleGuard';

const CONTROLS_DEMO = process.env.NEXT_PUBLIC_GROUND_MONITORING_CONTROLS === 'true';
const GROUND_MONITORING_SRC = `/ground-monitoring/index.html${CONTROLS_DEMO ? '?controls=demo' : ''}`;
/** No allow-same-origin (GM-02): the framed page must never share this origin's storage. */
const GROUND_MONITORING_SANDBOX = 'allow-scripts allow-forms allow-modals allow-downloads';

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
          sandbox={GROUND_MONITORING_SANDBOX}
          referrerPolicy="no-referrer"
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
