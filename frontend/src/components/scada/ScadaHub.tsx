'use client';

/**
 * /scada: the way into every SCADA screen. One card per screen, shown only with its module (the same
 * rule as the sidebar). It loads no data.
 */
import Link from 'next/link';
import { ArrowRight, Binary, Cpu, Droplets, FolderKanban, MapPinned, Rocket, Workflow } from 'lucide-react';
import { useRole } from '@/hooks/useRole';

interface ScadaScreen {
  href: string;
  title: string;
  desc: string;
  icon: React.ElementType;
  /** Shown if the user has any of these modules. */
  modules: readonly string[];
}

export const SCADA_SCREENS: readonly ScadaScreen[] = [
  { href: '/scada/controllers', title: '4G Controllers', desc: 'Live inputs, outputs, alarms and commands', icon: Cpu, modules: ['scada.controllers'] },
  { href: '/scada/ground-monitoring', title: 'Ground Monitoring', desc: 'Groundwater level, temperature and calibration', icon: Droplets, modules: ['scada.ground_monitoring'] },
  { href: '/sld', title: 'Process Mimic (SLD)', desc: 'Live process diagram of your assets', icon: Workflow, modules: ['scada.controllers', 'scada.ground_monitoring'] },
  { href: '/command-area-map', title: 'Command Area Map', desc: 'Controllers and wells on the map', icon: MapPinned, modules: ['scada.controllers', 'scada.ground_monitoring'] },
  { href: '/scada/controllers/programming', title: 'Controller Programming', desc: 'Rules, tags and USB upload', icon: Binary, modules: ['scada.controllers'] },
  { href: '/scada/hierarchy', title: 'Projects & Sites', desc: 'Projects, plants and sites', icon: FolderKanban, modules: ['scada.hierarchy'] },
  { href: '/scada/provisioning', title: 'Provisioning', desc: 'Board pinouts, batch tokens and pending devices', icon: Rocket, modules: ['scada.provisioning'] },
];

export function ScadaHub() {
  const { canAccessModule } = useRole();
  const screens = SCADA_SCREENS.filter((s) => s.modules.some((m) => canAccessModule(m)));

  return (
    <div className="max-w-[1440px] mx-auto px-3 sm:px-6 py-5 sm:py-6 space-y-5">
      <header>
        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight font-display text-foreground">SCADA</h1>
        <p className="text-sm text-muted-foreground mt-1">Choose a screen to monitor or operate your equipment.</p>
      </header>
      {screens.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-border bg-card p-6 text-sm text-muted-foreground text-center">
          No SCADA screens are enabled for your account. Ask an administrator to grant a SCADA module.
        </p>
      ) : (
        <ul className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3 sm:gap-4">
          {screens.map(({ href, title, desc, icon: Icon }) => (
            <li key={href}>
              <Link href={href} className="group flex h-full items-center gap-4 rounded-2xl border border-border/60 bg-card p-4 sm:p-5 hover:border-brand-500/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-brand-500/10 text-brand-700 dark:text-brand-300">
                  <Icon className="h-5 w-5" aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold text-foreground">{title}</span>
                  <span className="block text-sm text-muted-foreground">{desc}</span>
                </span>
                <ArrowRight className="h-4 w-4 shrink-0 text-muted-foreground group-hover:text-foreground" aria-hidden="true" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
