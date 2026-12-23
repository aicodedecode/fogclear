export interface Params {
  omega: number;
  cgain: number;
  flat: number;
  expo: number;
  gam: number;
  nr: number;
  dn: number;
  edge: number;
  mono: number;
}

export type PresetKey = 'light' | 'dense' | 'lane' | 'night' | 'off';

export const PARAM_DEFS: { k: keyof Params; name: string; min: number; max: number; step: number }[] = [
  { k: 'omega', name: 'Haze removal (omega)', min: 0, max: 1, step: 0.01 },
  { k: 'cgain', name: 'Max contrast gain', min: 1, max: 10, step: 0.1 },
  { k: 'flat', name: 'Flatten brightness', min: 0, max: 1, step: 0.01 },
  { k: 'expo', name: 'Exposure', min: 0.5, max: 3, step: 0.01 },
  { k: 'gam', name: 'Gamma', min: 0.4, max: 1.6, step: 0.01 },
  { k: 'nr', name: 'Temporal denoise', min: 0, max: 0.95, step: 0.01 },
  { k: 'dn', name: 'Spatial denoise', min: 0, max: 1, step: 0.01 },
  { k: 'edge', name: 'Lane / edge highlight', min: 0, max: 1, step: 0.01 },
  { k: 'mono', name: 'Monochrome', min: 0, max: 1, step: 0.01 }
];

export const PRESETS: Record<PresetKey, Params> = {
  light: { omega: 0.6, cgain: 2.5, flat: 0.3, expo: 1.1, gam: 0.95, nr: 0.3, dn: 0.3, edge: 0, mono: 0 },
  dense: { omega: 0.88, cgain: 5, flat: 0.55, expo: 1.25, gam: 0.85, nr: 0.4, dn: 0.55, edge: 0, mono: 0 },
  lane: { omega: 0.88, cgain: 6, flat: 0.6, expo: 1.2, gam: 0.85, nr: 0.45, dn: 0.65, edge: 0.85, mono: 1 },
  night: { omega: 0.3, cgain: 3, flat: 0.7, expo: 1.8, gam: 0.7, nr: 0.5, dn: 0.7, edge: 0, mono: 0 },
  off: { omega: 0, cgain: 1, flat: 0, expo: 1, gam: 1, nr: 0, dn: 0, edge: 0, mono: 0 }
};
