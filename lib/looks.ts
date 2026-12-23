import type { Look, Scene } from './engine';

export type Mode = 'auto' | 'light' | 'thick' | 'lanes' | 'night' | 'off';

export const MODES: { id: Mode; label: string; hint: string }[] = [
  { id: 'auto', label: 'Auto', hint: 'Reads the fog and light, adjusts itself' },
  { id: 'light', label: 'Light fog', hint: 'Thin fog, haze or smog' },
  { id: 'thick', label: 'Dense fog', hint: 'Heavy fog' },
  { id: 'lanes', label: 'Lanes', hint: 'Black and white, lane lines lit up' },
  { id: 'night', label: 'Night', hint: 'Dark roads, low light' },
  { id: 'off', label: 'Off', hint: 'Plain camera' }
];

export const LOOKS: Record<Exclude<Mode, 'auto'>, Look> = {
  light: { haze: 0.62, contrast: 2.4, level: 0.25, exposure: 1.08, gamma: 0.95, settle: 0.45, smooth: 0.3, edges: 0, mono: 0 },
  thick: { haze: 0.9, contrast: 4.5, level: 0.5, exposure: 1.2, gamma: 0.86, settle: 0.6, smooth: 0.55, edges: 0, mono: 0 },
  lanes: { haze: 0.9, contrast: 5.5, level: 0.55, exposure: 1.15, gamma: 0.85, settle: 0.6, smooth: 0.65, edges: 0.85, mono: 1 },
  night: { haze: 0.3, contrast: 2.8, level: 0.3, exposure: 1.4, gamma: 0.85, settle: 0.8, smooth: 0.75, edges: 0, mono: 0 },
  off: { haze: 0, contrast: 1, level: 0, exposure: 1, gamma: 1, settle: 0, smooth: 0, edges: 0, mono: 0 }
};

export const SLIDERS: { key: keyof Look; label: string; min: number; max: number; step: number }[] = [
  { key: 'haze', label: 'Fog removal', min: 0, max: 1, step: 0.01 },
  { key: 'contrast', label: 'Detail boost', min: 1, max: 8, step: 0.1 },
  { key: 'level', label: 'Even out brightness', min: 0, max: 1, step: 0.01 },
  { key: 'exposure', label: 'Brightness', min: 0.5, max: 3, step: 0.01 },
  { key: 'gamma', label: 'Shadows', min: 0.4, max: 1.6, step: 0.01 },
  { key: 'settle', label: 'Noise smoothing over time', min: 0, max: 0.95, step: 0.01 },
  { key: 'smooth', label: 'Noise smoothing', min: 0, max: 1, step: 0.01 },
  { key: 'edges', label: 'Lane highlight', min: 0, max: 1, step: 0.01 },
  { key: 'mono', label: 'Black and white', min: 0, max: 1, step: 0.01 }
];

const mixLook = (a: Look, b: Look, t: number): Look => {
  const out = { ...a };
  (Object.keys(a) as (keyof Look)[]).forEach((k) => { out[k] = a[k] + (b[k] - a[k]) * t; });
  return out;
};

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

// What Auto would pick for this scene, as a blend of the named looks.
export function autoTarget(scene: Scene): { look: Look; label: string } {
  const dark = clamp01((0.22 - scene.brightness) / 0.12);        // 0 daylight .. 1 night
  const fog = clamp01(scene.density);
  const day = mixLook(LOOKS.light, LOOKS.thick, fog);
  const look = mixLook(day, { ...LOOKS.night, haze: 0.2 + fog * 0.35 }, dark);
  const label = dark > 0.5 ? (fog > 0.45 ? 'Night fog' : 'Night') : fog > 0.55 ? 'Dense fog' : fog > 0.2 ? 'Light fog' : 'Clear';
  return { look, label };
}

// Ease the live look toward a target so Auto never jumps.
export function follow(current: Look, target: Look, rate = 0.08): Look {
  return mixLook(current, target, rate);
}
