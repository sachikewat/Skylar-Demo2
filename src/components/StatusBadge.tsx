import React from 'react';
import { CheckCircle2, AlertTriangle, XCircle, Clock, Info } from 'lucide-react';

export type SemanticTone = 'green' | 'amber' | 'red' | 'blue' | 'slate';

export function getToneForStatus(status: string): SemanticTone {
  const s = status.toLowerCase();
  if (['live', 'online', 'active', 'normal', 'on track', 'resolved', 'completed', 'strong', 'low', 'connected', 'sufficient', 'mapped zone', 'sandbox ready', 'stable'].includes(s)) {
    return 'green';
  }
  if (['degraded', 'warning', 'medium', 'moderate', 'at risk', 'delayed', 'stale', 'stale data', 'connecting', 'acknowledged', 'under investigation', 'weak', 'no data', 'data insufficient', 'unmapped gateway', 'needs check', 'insufficient_data', 'monitor'].includes(s)) {
    return 'amber';
  }
  if (['offline', 'critical', 'high', 'anomaly', 'breached', 'low battery', 'irregular', 'error', 'open', 'unauthorized', 'gateway offline', 'gateway disconnected', 'drift detected'].includes(s)) {
    return 'red';
  }
  if (['simulated', 'moving', 'in receiving', 'in storage', 'in dispatch', 'baseline', 'uninitialized'].includes(s)) {
    return 'blue';
  }
  return 'slate';
}

export const StatusLabel: React.FC<{ label: string; tone?: SemanticTone }> = ({ label, tone }) => {
  const resolved = tone || getToneForStatus(label);
  const styles: Record<SemanticTone, string> = {
    green: 'text-emerald-700',
    amber: 'text-amber-700',
    red: 'text-red-700',
    blue: 'text-[#C2410C]',
    slate: 'text-slate-600',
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
