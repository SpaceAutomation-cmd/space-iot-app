'use client';

import { useEffect, useState } from 'react';

/**
 * Local monotonic "now" (performance.now()), re-rendering every `intervalMs`.
 * Used with backend-provided telemetry ages so link states stay current without
 * comparing the browser's wall clock to server timestamps.
 */
export function useMonotonicNow(intervalMs: number): number {
  const [now, setNow] = useState(() => (typeof performance !== 'undefined' ? performance.now() : 0));
  useEffect(() => {
    const id = setInterval(() => setNow(performance.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}
