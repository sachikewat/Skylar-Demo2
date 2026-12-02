import React, { useState } from 'react';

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
      <div className="flex items-end justify-around gap-3 h-[calc(100%-28px)] pt-4 pb-1 border-b border-slate-200 dark:border-slate-800">
        {data.map((item, idx) => {
          const pct = Math.max(4, Math.round((item.value / maxVal) * 100));
          const secPct = item.secondaryValue ? Math.max(4, Math.round((item.secondaryValue / maxVal) * 100)) : 0;
          return (
            <div
              key={item.label}
              onMouseEnter={() => setHoveredIdx(idx)}
              onMouseLeave={() => setHoveredIdx(null)}
              className="relative flex-1 flex items-end justify-center gap-1.5 h-full max-w-[90px] cursor-pointer"
            >
              {hoveredIdx === idx && (
                <div className="absolute -top-2 left-1/2 -translate-x-1/2 -translate-y-full z-20 bg-slate-900 dark:bg-slate-800 border border-slate-700 text-white text-xs rounded-md px-2.5 py-1.5 whitespace-nowrap shadow-md pointer-events-none">
                  <div className="font-medium">{item.label}</div>
                  <div className="font-mono tabular-nums text-blue-200">
                    {primaryLabel}: {item.value}
                    {unit}
                  </div>
                  {item.secondaryValue !== undefined && (
                    <div className="font-mono tabular-nums text-slate-300">
                      {secondaryLabel}: {item.secondaryValue}
                      {unit}
                    </div>
                  )}
                </div>
              )}
              <div
                className="w-7 rounded-t transition-all duration-200"
                style={{
                  height: `${pct}%`,
                  backgroundColor: item.color || '#2563eb',
                  opacity: hoveredIdx === idx ? 1 : 0.88,
                }}
              />
              {item.secondaryValue !== undefined && (
                <div
                  className="w-4 rounded-t bg-slate-200 dark:bg-slate-700 border border-slate-300 dark:border-slate-600 transition-all duration-200"
                  style={{ height: `${secPct}%` }}
                />
              )}
            </div>
          );
        })}
      </div>
      <div className="flex items-center justify-around gap-3 pt-1.5">
        {data.map((item) => (
          <div key={item.label} className="flex-1 text-center text-xs text-slate-600 dark:text-slate-400 truncate max-w-[90px]">
            {item.label}
          </div>
        ))}
      </div>
    </div>
  );
};

export const SparkLine: React.FC<{ values: number[]; color?: string }> = ({ values, color = '#2563eb' }) => {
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
      <polyline fill="none" stroke={color} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" points={pts} />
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
      ? 'bg-emerald-600 dark:bg-emerald-500'
      : tone === 'amber'
      ? 'bg-amber-500'
      : tone === 'red'
      ? 'bg-red-600 dark:bg-red-500'
      : 'bg-blue-600 dark:bg-blue-500';

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-slate-700 dark:text-slate-300 truncate">{label}</span>
        <span className="font-mono tabular-nums text-slate-600 dark:text-slate-400 shrink-0">{rightText}</span>
      </div>
      <div className="h-2 w-full bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
        <div className={`h-full rounded-full transition-all duration-300 ${colorClass}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
};
