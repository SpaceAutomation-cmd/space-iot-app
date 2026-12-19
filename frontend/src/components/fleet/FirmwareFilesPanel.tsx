'use client';

/**
 * Firmware files for a controller: two tabs, config.h (ConfigHCard: masked secrets, Copy,
 * Download config.h) and the starter <controller>.ino sketch for the SpaceIoT library (Copy,
 * Download .ino). Works for every MCU + 4G module: without a saved board profile the files use the
 * default pinout from lib/firmwareTemplates.ts, labelled as such. Nothing is stored here.
 */
import { useId, useMemo, useState } from 'react';
import { Check, Copy, Download, Info } from 'lucide-react';
import type { ConfigHInput } from '@/lib/boardProfiles';
import { tokenizeConfigLine } from '@/lib/boardProfiles';
import type { CodeToken, TokenKind } from '@/lib/boardProfiles';
import { generateSketch, sketchDownload, sketchFilename, sketchName } from '@/lib/firmwareTemplates';
import type { FirmwareProfile } from '@/lib/firmwareTemplates';
import { modemSpec } from '@/lib/hardwareCatalog';
import { ioCountsOfPins } from '@/lib/boardProfiles';
import { ioSummary } from '@/lib/controllerChannels';
import { ConfigHCard } from './ConfigHCard';

const TOKEN_CLS: Record<TokenKind, string> = {
  comment: 'text-slate-500', directive: 'text-purple-400', macro: 'text-sky-300', string: 'text-amber-300',
  number: 'text-green-300', keyword: 'text-purple-400', plain: 'text-slate-200',
};

export function saveTextFile(file: { filename: string; type: string; text: string }) {
  const url = URL.createObjectURL(new Blob([file.text], { type: file.type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = file.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function SketchCard({ text, controllerId }: { text: string; controllerId: string | null }) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lines = useMemo(() => text.trimEnd().split('\n').map(tokenizeConfigLine), [text]);
  const copy = async () => {
    setError(null);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setError('Copy failed. Use Download instead.');
    }
  };
  return (
    <section className="rounded-xl bg-sky-500/5 border border-sky-500/20 px-3 py-3 text-xs text-muted-foreground space-y-2" aria-label="Starter sketch (.ino)">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-semibold text-sky-700 dark:text-sky-400">Starter sketch (<code className="font-mono">{sketchFilename(controllerId)}</code>)</p>
        <div className="flex items-center gap-1.5">
          <button type="button" onClick={copy} className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-border/60 hover:bg-muted/40">
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" /> : <Copy className="w-3.5 h-3.5" aria-hidden="true" />} {copied ? 'Copied' : 'Copy'}
          </button>
          <button type="button" onClick={() => saveTextFile(sketchDownload(controllerId, text))} className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-sky-500/40 text-sky-700 dark:text-sky-300 hover:bg-sky-500/10">
            <Download className="w-3.5 h-3.5" aria-hidden="true" /> Download .ino
          </button>
        </div>
      </div>
      <p className="text-[11px]">
        Save it with <code className="font-mono text-foreground">config.h</code> in a folder named <code className="font-mono text-foreground">{sketchName(controllerId)}/</code> and install
        {' '}<code className="font-mono text-foreground">firmware/libraries/SpaceIoT</code> into your Arduino libraries folder.
      </p>
      <pre className="rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 font-mono text-[10.5px] leading-relaxed overflow-auto max-h-56" tabIndex={0} aria-label=".ino contents">
        {lines.map((tokens: CodeToken[], i) => (
          <div key={i} className="whitespace-pre">{tokens.length ? tokens.map((t, j) => <span key={j} className={TOKEN_CLS[t.kind]}>{t.text}</span>) : ' '}</div>
        ))}
      </pre>
      {error && <p role="alert" className="text-red-700 dark:text-red-400">{error}</p>}
    </section>
  );
}

export function FirmwareFilesPanel({ input, profile, controllerId }: { input: ConfigHInput; profile: FirmwareProfile; controllerId: string | null }) {
  const id = useId();
  const [tab, setTab] = useState<'config' | 'ino'>('config');
  const name = sketchName(controllerId);
  const modem = modemSpec(profile.modem);
  const sketch = useMemo(
    () => generateSketch({ profile, controllerId, controllerLabel: input.controllerLabel ?? null }),
    [profile, controllerId, input.controllerLabel],
  );
  const tabs = [['config', 'config.h'], ['ino', sketchFilename(controllerId)]] as const;
  return (
    <div className="space-y-2" data-testid="firmware-files">
      <div className="flex flex-wrap gap-1.5 text-[11px]">
        {profile.synthetic
          ? <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-sky-500/30 bg-sky-500/10 text-sky-800 dark:text-sky-300" data-testid="default-pinout-badge"><Info className="w-3 h-3" aria-hidden="true" /> {profile.name}</span>
          : <span className="px-2 py-0.5 rounded-full border border-border/60">Board {profile.code} {profile.hardwareRevision}</span>}
        <span className="px-2 py-0.5 rounded-full border border-border/60" data-testid="driver-badge">SpaceIoT {modem.vendor} driver</span>
        <span className="px-2 py-0.5 rounded-full border border-border/60 font-mono" data-testid="io-badge">{ioSummary(ioCountsOfPins(profile.pins))}</span>
      </div>
      {profile.synthetic && (
        <p className="text-[11px] text-muted-foreground">
          No saved board profile matches this MCU + 4G module, so both files use the default {profile.mcu} pinout. Save it in the Board Pinout Library
          as <code className="font-mono">{profile.code} {profile.hardwareRevision}</code> before flashing{profile.hasWifiMac ? '' : ': boards without a Wi-Fi MAC are only accepted at bootstrap when their profile is saved'}.
        </p>
      )}
      {profile.errors.length > 0 && (
        <ul role="alert" className="rounded-xl border border-red-500/30 bg-red-500/5 px-3 py-2 text-[11px] text-red-800 dark:text-red-300 space-y-0.5">
          <li>This pin map does not pass the {profile.mcu} pin rules: fix it in the Board Pinout Library (or choose a smaller I/O mix).</li>
          {profile.errors.map((e, i) => <li key={i}><span className="font-mono">{e.path}</span>: {e.message}</li>)}
        </ul>
      )}
      <div role="tablist" aria-label="Firmware files" className="inline-flex rounded-lg border border-border/50 p-0.5 text-xs">
        {tabs.map(([k, label]) => (
          <button key={k} type="button" role="tab" id={`${id}-${k}`} aria-selected={tab === k} aria-controls={`${id}-${k}-panel`} onClick={() => setTab(k)}
            className={`px-2.5 py-1 rounded-md font-mono ${tab === k ? 'bg-brand-500/15 text-brand-700 dark:text-brand-300 font-medium' : 'text-muted-foreground'}`}>
            {label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${id}-${tab}-panel`} aria-labelledby={`${id}-${tab}`}>
        {tab === 'config'
          ? <ConfigHCard compact hideHardware sketch={name} input={input} />
          : <SketchCard text={sketch} controllerId={controllerId} />}
      </div>
    </div>
  );
}
