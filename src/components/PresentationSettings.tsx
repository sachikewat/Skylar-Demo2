import React from 'react';
import { chartKeys, chartPalettes, defaultPresentation, fontThemes, paletteColors, type Presentation } from '../lib/presentation.js';
import { resolveAppUrl } from '../lib/api.js';
import { resizeBrandLogo } from '../lib/brandLogo.js';

const accents = { Orange: '#c2410c', Blue: '#0d597c', Emerald: '#047857', Indigo: '#4338ca',
  Crimson: '#be123c', Teal: '#0f766e', Purple: '#7e22ce', Amber: '#a16207', Rose: '#be185d', Slate: '#334155' };
const inputClass = 'rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900';
const buttonClass = 'rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 aria-pressed:ring-2 aria-pressed:ring-[var(--focus-ring)]';

export function PresentationSettings({ value, onChange, disabled, onError, onUploading }: {
  value: Presentation;
  onChange: (patch: Partial<Presentation>) => void;
  disabled: boolean;
  onError: (message: string) => void;
  onUploading: (uploading: boolean) => void;
}) {
  return (
    <fieldset disabled={disabled} className="app-panel space-y-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">Theme, Font &amp; Chart Colors</h2>
        <button type="button" className={buttonClass} onClick={() => onChange(defaultPresentation)}>Reset branding and theme defaults</button>
      </div>
      <div className="space-y-2">
        <h3 className="text-sm font-semibold">App accent</h3>
        <div className="flex flex-wrap items-center gap-2">
          {Object.entries(accents).map(([name, color]) => (
            <button key={name} type="button" aria-pressed={value.accent === color} className={buttonClass} onClick={() => onChange({ accent: color })}>
              <span className="mr-1.5 inline-block size-3 rounded-full" style={{ backgroundColor: color }} aria-hidden="true" />
              {name}
            </button>
          ))}
          <label className="inline-flex items-center gap-2 text-xs">Custom accent
            <input type="color" value={value.accent} onChange={(e) => onChange({ accent: e.target.value })} />
          </label>
        </div>
      </div>
      <label className="grid max-w-sm gap-1 text-sm font-medium">Workspace font
        <select className={inputClass} value={value.font} onChange={(e) => onChange({ font: e.target.value as Presentation['font'] })}>
          {Object.entries(fontThemes).map(([key, [label]]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </label>
      <p className="rounded-lg border border-slate-200 p-3 text-sm" style={{ fontFamily: fontThemes[value.font][1] || undefined }}>
        {value.name} · {value.subtitle || 'Warehouse asset tracking'} · 12 transitions
      </p>
      <div className="space-y-2">
        <h3 className="text-sm font-semibold">Chart palette</h3>
        <div className="flex flex-wrap gap-2">
          {(Object.keys(chartPalettes) as Array<keyof typeof chartPalettes>).map((name) => {
            const colors = paletteColors(name);
            return (
              <button key={name} type="button" className={buttonClass}
                aria-pressed={chartKeys.every((key) => value.charts[key] === colors[key])}
                onClick={() => onChange({ charts: colors })}>{name}</button>
            );
          })}
        </div>
        <div className="flex flex-wrap gap-3">
          {chartKeys.map((key) => (
            <label key={key} className="inline-flex items-center gap-1.5 text-xs capitalize">{key}
              <input type="color" value={value.charts[key]}
                onChange={(e) => onChange({ charts: { ...value.charts, [key]: e.target.value } })} />
            </label>
          ))}
        </div>
      </div>
      <div className="space-y-3 border-t border-slate-200 pt-4">
        <h2 className="text-base font-semibold">Company Branding</h2>
        <div className="grid gap-3 sm:grid-cols-3">
          {([['company', 'Company name', 90], ['name', 'Brand name', 60], ['subtitle', 'Brand subtitle', 70]] as const).map(([key, label, max]) => (
            <label key={key} className="grid gap-1 text-sm">{label}
              <input className={inputClass} value={value[key]} maxLength={max} onChange={(e) => onChange({ [key]: e.target.value })} />
            </label>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <img className="size-12 object-contain" src={value.logo || resolveAppUrl('/app-logo.png')} alt="Workspace logo preview" />
          <label className="grid gap-1 text-xs">Company logo (PNG, JPEG or WebP)
            <input type="file" accept="image/png,image/jpeg,image/webp" onChange={async (e) => {
              const file = e.currentTarget.files?.[0];
              e.currentTarget.value = '';
              if (!file) return;
              if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 2_000_000) {
                onError('Choose a PNG, JPEG or WebP logo smaller than 2 MB.');
                return;
              }
              const url = URL.createObjectURL(file);
              onUploading(true);
              try {
                onChange({ logo: await resizeBrandLogo(url) });
              } catch {
                onError('The logo could not be read.');
              } finally {
                URL.revokeObjectURL(url);
                onUploading(false);
              }
            }} />
          </label>
          {value.logo && <button type="button" className={buttonClass} onClick={() => onChange({ logo: '' })}>Use default logo</button>}
        </div>
      </div>
    </fieldset>
  );
}
