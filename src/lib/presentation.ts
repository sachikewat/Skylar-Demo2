export const fontThemes = {
  system: ['D2 Default', ''],
  jakarta: ['Plus Jakarta Sans', '"Plus Jakarta Sans", system-ui, sans-serif'],
  dm: ['DM Sans', '"DM Sans", system-ui, sans-serif'],
  segoe: ['Segoe UI', '"Segoe UI", system-ui, sans-serif'],
  arial: ['Arial', 'Arial, Helvetica, sans-serif'],
  georgia: ['Georgia', 'Georgia, serif'],
  mono: ['JetBrains Mono', '"JetBrains Mono", monospace'],
} as const;

export const chartPalettes = {
  'D2 Blue': ['#0d597c', '#a1cbe1', '#15803d', '#b91c1c', '#a16207'],
  'Ocean & Cyan': ['#2563eb', '#0891b2', '#0f766e', '#be123c', '#b45309'],
  'High Contrast': ['#4338ca', '#0e7490', '#166534', '#991b1b', '#854d0e'],
  'Forest & Gold': ['#166534', '#b45309', '#0f766e', '#9f1239', '#a16207'],
  'Vibrant Studio': ['#7e22ce', '#0284c7', '#15803d', '#be185d', '#c2410c'],
} as const;

export const chartKeys = ['observed', 'expected', 'normal', 'critical', 'warning'] as const;
type ChartKey = typeof chartKeys[number];

export function paletteColors(palette: keyof typeof chartPalettes) {
  return Object.fromEntries(chartKeys.map((key, index) => [key, chartPalettes[palette][index]])) as Record<ChartKey, string>;
}

export const defaultPresentation = {
  company: '',
  name: 'BLE Analytics',
  subtitle: '',
  logo: '',
  accent: '#0d597c',
  font: 'system' as keyof typeof fontThemes,
  charts: paletteColors('D2 Blue'),
};
export type Presentation = typeof defaultPresentation;
export const presentationKey = 'general.presentation';
const hexColor = /^#[\da-f]{6}$/i;
const logoData = /^data:image\/png;base64,iVBORw0KGgo[\dA-Za-z+/]*={0,2}$/;

export function readPresentation(value: unknown): Presentation | null {
  if (!value || typeof value !== 'object') return null;
  const p = value as Partial<Presentation>;
  if (typeof p.company !== 'string' || p.company.length > 90 ||
      typeof p.name !== 'string' || !p.name.trim() || p.name.length > 60 ||
      typeof p.subtitle !== 'string' || p.subtitle.length > 70 ||
      typeof p.logo !== 'string' || p.logo.length > 300_000 || (p.logo && !logoData.test(p.logo)) ||
      typeof p.accent !== 'string' || !hexColor.test(p.accent) ||
      typeof p.font !== 'string' || !Object.hasOwn(fontThemes, p.font)) return null;
  const charts = p.charts;
  if (!charts || !chartKeys.every((key) => typeof charts[key] === 'string' && hexColor.test(charts[key]))) return null;
  return {
    company: p.company.trim(), name: p.name.trim(), subtitle: p.subtitle.trim(), logo: p.logo,
    accent: p.accent, font: p.font,
    charts: Object.fromEntries(chartKeys.map((key) => [key, charts[key]])) as Record<ChartKey, string>,
  };
}
