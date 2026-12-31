'use client';

/**
 * "<MCU> + <4G module> — Sketch Configuration (config.h)" card. The MCU and module come from the
 * board profile (shown as locked selectors; change them by creating a new hardware revision;
 * hideHardware drops them where the page already has its own MCU / 4G module selectors). When the
 * firmware is a generated starter sketch (sketch="<name>"), the save hint points at that folder. Same look as the Wi-Fi device
 * sketch card (AddDeviceModal), on an always-dark code surface. Secrets (one-time MQTT password,
 * provisioning token) are masked on screen until revealed; Copy and Download always contain the
 * real values. Nothing here is stored anywhere — the text lives only in this component.
 */
import { useMemo, useState } from 'react';
import { AlertTriangle, Check, Copy, Download, Eye, EyeOff } from 'lucide-react';
import {
  CONFIG_H_FILENAME, ConfigHInput, CodeToken, TokenKind, configHDownload, firmwareTarget, generateConfigH, hasPlaceholders,
  DEFAULT_FAILSAFE_AFTER_S, FAILSAFE_CHOICES, ioCountsOfPins, shortHash, tokenizeConfigLine,
} from '@/lib/boardProfiles';
import { MCU_CATALOG, MCU_IDS, MODEM_CATALOG, MODEM_IDS, mcuSpec, modemSpec } from '@/lib/hardwareCatalog';
import { ioSummary } from '@/lib/controllerChannels';

const TOKEN_CLS: Record<TokenKind, string> = {
  comment: 'text-slate-500',
  directive: 'text-purple-400',
  macro: 'text-sky-300',
  string: 'text-amber-300',
  number: 'text-green-300',
  keyword: 'text-purple-400',
  plain: 'text-slate-200',
};

const mask = (v: string | null | undefined) => (v ? '*'.repeat(Math.min(Math.max(v.length, 8), 24)) : v);

/** The download is always named exactly config.h — the sketch includes it by that name. */
export function ConfigHCard({ input: base, compact = false, hideHardware = false, sketch }: { input: ConfigHInput; compact?: boolean; hideHardware?: boolean; sketch?: string }) {
  const [failsafeAfterS, setFailsafeAfterS] = useState(base.failsafeAfterS ?? DEFAULT_FAILSAFE_AFTER_S);
  const input = useMemo<ConfigHInput>(() => ({ ...base, failsafeAfterS }), [base, failsafeAfterS]);
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasSecret = !!(input.mqttPassword || input.provisioningToken);
  const full = useMemo(() => generateConfigH(input), [input]);
  const shown = useMemo(
    () => (revealed || !hasSecret ? full : generateConfigH({ ...input, mqttPassword: mask(input.mqttPassword), provisioningToken: mask(input.provisioningToken) })),
    [full, revealed, hasSecret, input],
  );
  const lines = useMemo(() => shown.trimEnd().split('\n').map(tokenizeConfigLine), [shown]);
  const placeholders = hasPlaceholders(full);
  const mcu = mcuSpec(input.profile.mcu);
  const modem = modemSpec(input.profile.modem);
  const target = sketch ? { dir: sketch, file: `${sketch}.ino`, library: true } : firmwareTarget(mcu.id, modem.id, input.profile.pins);
  const io = ioCountsOfPins(input.profile.pins);

  const copy = async () => {
    setError(null);
    try {
      await navigator.clipboard.writeText(full);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setError('Copy failed. Use Download instead.');
    }
  };
  const download = () => {
    const file = configHDownload(full);
    const url = URL.createObjectURL(new Blob([file.text], { type: file.type }));
    const a = document.createElement('a');
    a.href = url;
    a.download = file.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  return (
    <section className="rounded-xl bg-sky-500/5 border border-sky-500/20 px-3 py-3 text-xs text-muted-foreground space-y-2" aria-label="Sketch configuration (config.h)">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-semibold text-sky-700 dark:text-sky-400 flex items-center gap-1.5">
          📶 {mcu.id} + {modem.id} 4G — Sketch Configuration (<code className="font-mono">config.h</code>)
        </p>
        <div className="flex items-center gap-1.5">
          {hasSecret && (
            <button type="button" onClick={() => setRevealed((v) => !v)} aria-pressed={revealed} className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-border/60 hover:bg-muted/40">
              {revealed ? <EyeOff className="w-3.5 h-3.5" aria-hidden="true" /> : <Eye className="w-3.5 h-3.5" aria-hidden="true" />} {revealed ? 'Hide' : 'Reveal'}
            </button>
          )}
          <button type="button" onClick={copy} className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-border/60 hover:bg-muted/40">
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" /> : <Copy className="w-3.5 h-3.5" aria-hidden="true" />} {copied ? 'Copied' : 'Copy'}
          </button>
          <button type="button" onClick={download} className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-sky-500/40 text-sky-700 dark:text-sky-300 hover:bg-sky-500/10">
            <Download className="w-3.5 h-3.5" aria-hidden="true" /> Download config.h
          </button>
        </div>
      </div>
      {!hideHardware && <div className="grid grid-cols-1 sm:grid-cols-2 gap-2" data-testid="config-h-hardware">
        <label className="block"><span className="block text-[11px] mb-0.5">MCU</span>
          <select aria-label="MCU" value={mcu.id} disabled title="Set by the board profile" className="w-full px-2 py-1 text-xs rounded-lg bg-card/80 border border-border/50 disabled:opacity-80 dark:[color-scheme:dark]">
            {MCU_IDS.map((id) => <option key={id} value={id}>{MCU_CATALOG[id].name}</option>)}
          </select></label>
        <label className="block"><span className="block text-[11px] mb-0.5">4G module</span>
          <select aria-label="4G module" value={modem.id} disabled title="Set by the board profile" className="w-full px-2 py-1 text-xs rounded-lg bg-card/80 border border-border/50 disabled:opacity-80 dark:[color-scheme:dark]">
            {MODEM_IDS.map((id) => <option key={id} value={id}>{MODEM_CATALOG[id].name}</option>)}
          </select></label>
        <p className="sm:col-span-2 text-[11px]">Set by the board profile; clone a new hardware revision to change them.</p>
      </div>}
      <label className="block"><span className="block text-[11px] mb-0.5">Turn outputs off after losing the connection for</span>
        <select aria-label="Output fail-safe time" value={failsafeAfterS} onChange={(e) => setFailsafeAfterS(Number(e.target.value))} className="w-full sm:w-1/2 px-2 py-1 text-xs rounded-lg bg-card/80 border border-border/50 dark:[color-scheme:dark]">
          {FAILSAFE_CHOICES.map((c) => <option key={c.seconds} value={c.seconds}>{c.label}</option>)}
        </select></label>
      {failsafeAfterS === 0 && (
        <p role="alert" className="flex items-start gap-1.5 text-amber-700 dark:text-amber-400" data-testid="failsafe-hold-warning">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          Pumps and valves stay as they are when the connection is lost, and nobody can switch them off remotely.
        </p>
      )}
      <p className="text-[11px]" data-testid="config-h-save-hint">
        Save directly into <code className="font-mono text-foreground">{target.dir}/{CONFIG_H_FILENAME}</code> and open{' '}
        <code className="font-mono text-foreground">{target.file}</code> in Arduino IDE.
        {target.library && <> Install <code className="font-mono text-foreground">firmware/libraries/SpaceIoT</code> into your Arduino libraries folder first.</>}
      </p>
      {modem.notes.map((note) => (
        <p key={note} className="flex items-start gap-1.5 text-amber-700 dark:text-amber-400" data-testid="modem-note">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          {modem.name}: {note}
        </p>
      ))}
      <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-[11px]">
        <span>Board <span className="font-mono text-foreground">{input.profile.code} {input.profile.hardwareRevision}</span></span>
        <span>Pinout hash <span className="font-mono text-foreground" title={input.profile.pinoutHash}>{shortHash(input.profile.pinoutHash)}</span></span>
        <span data-testid="config-h-io">I/O <span className="font-mono text-foreground">{ioSummary(io)}</span></span>
        <span>Mode <span className="text-foreground">{input.mode === 'zero-touch' ? 'Zero-touch batch' : 'Single-device manual'}</span></span>
      </div>
      <pre className={`rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 font-mono text-[10.5px] leading-relaxed overflow-auto ${compact ? 'max-h-56' : 'max-h-96'}`} tabIndex={0} aria-label="config.h contents">
        {lines.map((tokens: CodeToken[], i) => (
          <div key={i} className="whitespace-pre">
            {tokens.length ? tokens.map((t, j) => <span key={j} className={TOKEN_CLS[t.kind]}>{t.text}</span>) : ' '}
          </div>
        ))}
      </pre>
      {placeholders && (
        <p className="flex items-start gap-1.5 text-amber-700 dark:text-amber-400">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          Still contains REPLACE placeholders — the firmware refuses to build until they are filled in.
        </p>
      )}
      {hasSecret && <p className="text-[11px]">Contains a secret. Download it straight to the flashing PC; do not paste it in chat or e-mail.</p>}
      {error && <p role="alert" className="text-red-700 dark:text-red-400">{error}</p>}
    </section>
  );
}
