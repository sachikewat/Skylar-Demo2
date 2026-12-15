import React, { useId, useState } from 'react';
import { useApp } from '../context/AppContext.js';

interface BarItem {
  label: string;
  value: number;
  secondaryValue?: number;
  color?: string;
}

export const InteractiveBarChart: React.FC<{
  data: BarItem[];
  unit?: string;
  secondaryLabel?: string;
  primaryLabel?: string;
  height?: number;
}> = ({ data, unit = '', primaryLabel = 'Value', secondaryLabel = 'Expected', height = 180 }) => {
  const { presentation: { charts } } = useApp();
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const maxVal = Math.max(1, ...data.flatMap((d) => [d.value, d.secondaryValue || 0]));

  if (data.length === 0) {
    return (
      <div className="flex items-center justify-center text-xs text-slate-400" style={{ height }}>
        No chart observations available
      </div>
    );
  }

  return (
    <div className="relative select-none" style={{ height }}>
      <div className="flex items-end justify-around gap-3 h-[calc(100%-28px)] pt-4 pb-1 border-b border-[#DCEAF2]">
        {data.map((item, idx) => {
          const pct = Math.max(6, Math.round((item.value / maxVal) * 100));
          const secPct = item.secondaryValue ? Math.max(6, Math.round((item.secondaryValue / maxVal) * 100)) : 0;
          return (
            <div
              key={item.label}
              onMouseEnter={() => setHoveredIdx(idx)}
              onMouseLeave={() => setHoveredIdx(null)}
              className="relative flex-1 flex items-end justify-center gap-1.5 h-full max-w-[90px] cursor-pointer"
            >
              {hoveredIdx === idx && (
                <div className="absolute -top-2 left-1/2 -translate-x-1/2 -translate-y-full z-20 bg-[#0D597C] text-white text-xs rounded-lg px-2.5 py-1.5 whitespace-nowrap shadow-md pointer-events-none">
                  <div className="font-medium">{item.label}</div>
                  <div className="font-mono tabular-nums text-white/95">
                    {primaryLabel}: {item.value}
                    {unit}
                  </div>
                  {item.secondaryValue !== undefined && (
                    <div className="font-mono tabular-nums text-[#EBF6FB]">
                      {secondaryLabel}: {item.secondaryValue}
                      {unit}
                    </div>
                  )}
                </div>
              )}
              <div
                className="w-7 rounded-t-lg transition-all duration-200"
                style={{
                  height: `${pct}%`,
                  backgroundColor: item.color || charts.observed,
                  opacity: hoveredIdx === idx ? 1 : 0.9,
                }}
              />
              {item.secondaryValue !== undefined && (
                <div
                  className="w-4 rounded-t-md transition-all duration-200"
                  style={{ height: `${secPct}%`, backgroundColor: charts.expected }}
                />
              )}
            </div>
          );
        })}
      </div>
      <div className="flex items-center justify-around gap-3 pt-1.5">
        {data.map((item) => (
          <div key={item.label} className="flex-1 text-center text-xs text-slate-600 truncate max-w-[90px]">
            {item.label}
          </div>
        ))}
      </div>
    </div>
  );
};

export interface AreaPoint {
  label: string;
  value: number;
  subLabel?: string;
}

export const SmoothAreaChart: React.FC<{
  data: AreaPoint[];
  unit?: string;
  height?: number;
  strokeColor?: string;
}> = ({ data, unit = '%', height = 190, strokeColor }) => {
  const { presentation: { charts } } = useApp();
  const color = strokeColor ?? charts.observed;
  const gradId = useId();
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  if (data.length === 0) {
    return (
      <div className="flex items-center justify-center text-xs text-slate-400" style={{ height }}>
        No time-series data available
      </div>
    );
  }

  const pts = data.length === 1 ? [data[0], data[0]] : data;
  const maxVal = Math.max(1, ...pts.map((d) => d.value));
  const minVal = Math.min(0, ...pts.map((d) => d.value));
  const range = Math.max(1, maxVal - minVal);
  const W = 560;
  const H = 150;
  const padX = 10;
  const padY = 14;

  const coords = pts.map((d, i) => {
    const x = padX + (i / (pts.length - 1)) * (W - padX * 2);
    const y = H - padY - ((d.value - minVal) / range) * (H - padY * 2);
    return { x, y, ...d };
  });

  const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ');
  const areaPath = `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${H} L ${coords[0].x.toFixed(1)} ${H} Z`;
  const activeIdx = hoveredIdx !== null && coords[hoveredIdx] ? hoveredIdx : Math.floor(coords.length / 2);
  const active = coords[activeIdx];

  return (
    <div className="relative select-none" style={{ height }}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        className="w-full h-[calc(100%-24px)] overflow-visible"
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.22" />
            <stop offset="100%" stopColor={color} stopOpacity="0.01" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75].map((frac) => (
          <line
            key={frac}
            x1={padX}
            y1={H * frac}
            x2={W - padX}
            y2={H * frac}
            stroke="#DCEAF2"
            strokeWidth="1"
          />
        ))}
        <path d={areaPath} fill={`url(#${gradId})`} />
        <path
          d={linePath}
          fill="none"
          stroke={color}
          strokeWidth="2.25"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {active && (
          <>
            <line
              x1={active.x}
              y1={padY}
              x2={active.x}
              y2={H}
              stroke="#7CC5E3"
              strokeDasharray="3 3"
              strokeWidth="1.25"
            />
            <circle cx={active.x} cy={active.y} r="4.5" fill={color} stroke="#FFFFFF" strokeWidth="2" />
          </>
        )}
        {coords.map((c, idx) => (
          <rect
            key={`${c.label}-${idx}`}
            x={c.x - 14}
            y={0}
            width={28}
            height={H}
            fill="transparent"
            className="cursor-pointer"
            onMouseEnter={() => setHoveredIdx(idx)}
            onMouseLeave={() => setHoveredIdx(null)}
          />
        ))}
      </svg>

      {active && (
        <div
          className="absolute top-2 pointer-events-none bg-[#0D597C] text-white rounded-lg px-2.5 py-1 text-[11px] shadow-md transition-all"
          style={{
            left: `clamp(8px, calc(${(active.x / W) * 100}% - 44px), calc(100% - 140px))`,
          }}
        >
          <div className="text-[10px] text-[#EBF6FB] truncate max-w-[125px]">{active.label}</div>
          <div className="font-mono font-semibold tabular-nums">
            {active.value}
            {unit}
          </div>
        </div>
      )}

      <div className="flex items-center justify-between px-2 pt-1 text-[11px] text-slate-500 font-mono">
        <span className="truncate max-w-[90px]">{data[0]?.label}</span>
        {data.length > 2 && <span className="truncate max-w-[90px]">{data[Math.floor(data.length / 2)]?.label}</span>}
        <span className="truncate max-w-[90px]">{data[data.length - 1]?.label}</span>
      </div>
    </div>
  );
};

export const SparkLine: React.FC<{ values: number[]; color?: string }> = ({ values, color }) => {
  const { presentation: { charts } } = useApp();
  if (values.length < 2) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = Math.max(1, max - min);
  const pts = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * 64;
      const y = 20 - ((v - min) / range) * 16;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg width="64" height="24" viewBox="0 0 64 24" className="shrink-0">
      <polyline fill="none" stroke={color ?? charts.observed} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" points={pts} />
    </svg>
  );
};

export const HorizontalProgressBar: React.FC<{
  value: number;
  max: number;
  label: string;
  rightText: string;
  tone?: 'blue' | 'green' | 'amber' | 'red';
}> = ({ value, max, label, rightText, tone = 'blue' }) => {
  const pct = Math.min(100, Math.max(0, Math.round((value / Math.max(1, max)) * 100)));
  const colorClass =
    tone === 'green'
      ? 'bg-emerald-600'
      : tone === 'amber'
      ? 'bg-amber-500'
      : tone === 'red'
      ? 'bg-red-600'
      : 'bg-[#0D597C]';

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-slate-700 truncate">{label}</span>
        <span className="font-mono tabular-nums text-slate-600 shrink-0">{rightText}</span>
      </div>
      <div className="h-2 w-full bg-[#EBF6FB] rounded-full overflow-hidden">
        <div className={`h-full rounded-full transition-all duration-300 ${colorClass}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
};
