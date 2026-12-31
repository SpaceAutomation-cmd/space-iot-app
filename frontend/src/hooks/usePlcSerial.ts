'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { EMPTY_TELEMETRY, PlcLink, PlcTelemetry, readLine, serialApi } from '@/lib/plcSerial';

const LOG_LINES = 200;
/** Opening the port may restart an ESP32 board: wait for it to boot before asking for its details. */
const BOOT_DELAY_MS = 1_200;

export type SerialStatus = 'idle' | 'connecting' | 'connected';

export interface PlcSerial {
  /** null until the browser has been checked (first render, server rendering). */
  supported: boolean | null;
  status: SerialStatus;
  error: string | null;
  busy: boolean;
  telemetry: PlcTelemetry;
  log: string[];
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
  /** Sends one line without waiting for running transfers (STOP must always get through). */
  send: (command: string) => Promise<void>;
  /** Runs one multi-step exchange at a time; rejects while another is running. */
  run: <T>(task: (link: PlcLink) => Promise<T>) => Promise<T>;
}

const message = (e: unknown) => (e instanceof Error ? e.message : 'The controller could not be reached.');

/**
 * USB connection to one CPU. Every callback is stable. Leaving the page closes the port and sends
 * nothing: a running program keeps running.
 */
export function usePlcSerial(): PlcSerial {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [status, setStatus] = useState<SerialStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [telemetry, setTelemetry] = useState<PlcTelemetry>(EMPTY_TELEMETRY);
  const [log, setLog] = useState<string[]>([]);
  const link = useRef<PlcLink | null>(null);
  const opening = useRef(false);
  const running = useRef(false);
  const mounted = useRef(true);
  const bootTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    mounted.current = true;
    setSupported(serialApi() !== null);
    return () => {
      mounted.current = false;
      clearTimeout(bootTimer.current);
      void link.current?.close();
      link.current = null;
    };
  }, []);

  const append = useCallback((line: string) => setLog((l) => [...l.slice(1 - LOG_LINES), line]), []);

  const send = useCallback(async (command: string) => {
    if (!link.current) throw new Error('The controller is not connected.');
    append(`> ${command}`);
    await link.current.send(command);
  }, [append]);

  const connect = useCallback(async () => {
    const api = serialApi();
    if (!api || link.current || opening.current) return;
    opening.current = true;
    setError(null);
    setStatus('connecting');
    try {
      const port = await api.requestPort();
      setTelemetry(EMPTY_TELEMETRY);
      const opened = await PlcLink.open(port, (line) => {
        if (!mounted.current) return;
        append(line);
        setTelemetry((t) => readLine(t, line, performance.now()));
      }, (reason) => {
        clearTimeout(bootTimer.current);
        link.current = null;
        if (!mounted.current) return;
        setStatus('idle');
        setTelemetry(EMPTY_TELEMETRY);
        setError(reason);
      });
      if (!mounted.current) { await opened.close(); return; }
      link.current = opened;
      setStatus('connected');
      bootTimer.current = setTimeout(() => { send('INFO').catch(() => undefined); }, BOOT_DELAY_MS);
    } catch (e) {
      if (!mounted.current) return;
      setStatus('idle');
      // NotFoundError = the port picker was closed without a choice: not a fault.
      if (!(e instanceof Error && e.name === 'NotFoundError')) {
        setError('The USB port could not be opened. Close other programs that use it, then try again.');
      }
    } finally {
      opening.current = false;
    }
  }, [append, send]);

  const disconnect = useCallback(async () => { await link.current?.close(); }, []);

  const run = useCallback(async <T,>(task: (l: PlcLink) => Promise<T>): Promise<T> => {
    if (!link.current) throw new Error('The controller is not connected.');
    if (running.current) throw new Error('Another transfer is still running.');
    running.current = true;
    setBusy(true);
    try {
      return await task(link.current);
    } catch (e) {
      throw new Error(message(e));
    } finally {
      running.current = false;
      if (mounted.current) setBusy(false);
    }
  }, []);

  return { supported, status, error, busy, telemetry, log, connect, disconnect, send, run };
}
