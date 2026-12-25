/**
 * Display types and the pressure colour scale of the 3D manifold viewer (components/Manifold3DViewer.tsx).
 * They used to live next to an unused simulation hook (hooks/useManifoldSimulation.ts, removed: L-15).
 */

export interface ValveState {
  id: number;
  label: string;
  isOpen: boolean;
  pressure: number;
  flowRate: number;
}

export interface PressureReadings {
  inlet: number;
  postFilter: number;
  distribution: number;
  outlets: number[];
}

/** Colour band for a pressure in PSI: below 40 green, below 70 yellow, otherwise red. */
export function getPressureColor(pressure: number): 'green' | 'yellow' | 'red' {
  if (pressure < 40) return 'green';
  if (pressure < 70) return 'yellow';
  return 'red';
}
