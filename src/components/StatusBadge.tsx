import React from 'react';
import { CheckCircle2, AlertTriangle, XCircle, Clock, Info } from 'lucide-react';

export type SemanticTone = 'green' | 'amber' | 'red' | 'blue' | 'slate';

export function getToneForStatus(status: string): SemanticTone {
  const s = status.toLowerCase();
  if (['online', 'active', 'normal', 'on track', 'resolved', 'completed', 'strong', 'low', 'connected', 'sufficient', 'mapped zone', 'sandbox ready'].includes(s)) {
    return 'green';
  }
  if (['warning', 'medium', 'moderate', 'at risk', 'delayed', 'stale', 'stale data', 'connecting', 'acknowledged', 'under investigation', 'weak', 'no data', 'data insufficient', 'unmapped gateway'].includes(s)) {
    return 'amber';
  }
  if (['offline', 'critical', 'high', 'anomaly', 'breached', 'low battery', 'irregular', 'error', 'open', 'unauthorized', 'gateway offline'].includes(s)) {
    return 'red';
  }
  if (['moving', 'in receiving', 'in storage', 'in dispatch', 'baseline'].includes(s)) {
    return 'blue';
  }
  return 'slate';
}

export const StatusLabel: React.FC<{ label: string; tone?: SemanticTone }> = ({ label, tone }) => {
  const resolved = tone || getToneForStatus(label);
  const styles: Record<SemanticTone, string> = {
    green: 'text-emerald-700 dark:text-emerald-400',
    amber: 'text-amber-700 dark:text-amber-400',
    red: 'text-red-700 dark:text-red-400',
    blue: 'text-blue-700 dark:text-blue-400',
    slate: 'text-slate-600 dark:text-slate-400',
  };

  const Icon =
    resolved === 'green'
      ? CheckCircle2
      : resolved === 'amber'
      ? AlertTriangle
      : resolved === 'red'
      ? XCircle
      : resolved === 'blue'
      ? Clock
      : Info;

  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap ${styles[resolved]}`}>
      <Icon className="w-3.5 h-3.5 shrink-0" />
      <span>{label}</span>
    </span>
  );
};
