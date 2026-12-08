import { AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer } from 'recharts';
import { buildTrainingEvaluationHistory } from '../training/training-live-data';
import type { NormalizedEvaluation } from '../../lib/engine-evaluation';

interface EvalGraphProps {
  evaluations: readonly (NormalizedEvaluation | null)[];
  lastPly: number;
}

export function EvalGraph({ evaluations, lastPly }: EvalGraphProps) {
  const data = buildTrainingEvaluationHistory(evaluations, lastPly);
  if (data.every(point => point.score === null)) {
    return (
      <div className="shrink-0 min-h-[120px] w-full bg-surface rounded-lg border border-white/10 overflow-hidden shadow-md flex items-center justify-center">
        <span className="text-xs text-muted uppercase tracking-widest font-mono">No evaluation data</span>
      </div>
    );
  }

  return (
    <div role="img" aria-label={`Evaluation history from White's perspective. Ply ${lastPly}: ${data[lastPly].label}.`} className="shrink-0 h-[120px] min-h-[120px] w-full min-w-[100px] bg-surface rounded-lg border border-white/10 overflow-hidden shadow-md relative group mt-4">
      <div className="absolute top-2 left-3 z-10 pointer-events-none">
        <span className="text-[10px] text-foreground uppercase tracking-widest font-semibold">Eval History</span>
      </div>
      <ResponsiveContainer width="100%" height={120} minWidth={100}>
        <AreaChart data={data} margin={{ top: 3, right: 3, left: 3, bottom: 3 }}>
          <defs>
            <linearGradient id="splitColor" x1="0" y1="0" x2="0" y2="1" gradientUnits="userSpaceOnUse" gradientTransform="scale(1 120)">
              <stop offset="50%" stopColor="#e5e7eb" stopOpacity={0.9} />
              <stop offset="50%" stopColor="#64748b" stopOpacity={0.8} />
            </linearGradient>
          </defs>
          <XAxis dataKey="ply" hide />
          <YAxis domain={[-10, 10]} hide />
          <Tooltip filterNull={false} isAnimationActive={false} content={({ active, label }) => {
            const point = data[Number(label)];
            return active && point ? <div className="rounded bg-surface px-2 py-1 text-xs text-foreground">Ply {point.ply} · {point.label}</div> : null;
          }} />
          <Area type="stepAfter" dataKey="score" stroke="#cbd5e1" fill="url(#splitColor)" baseValue={0}
            connectNulls={false} activeDot={false} isAnimationActive={false}
            dot={({ cx, cy, payload }) => payload.score !== null && Number.isFinite(cy)
              ? <circle key={payload.ply} cx={cx} cy={cy} r={2} fill="#cbd5e1"><title>Ply {payload.ply}: {payload.label}</title></circle>
              : <g key={payload.ply} />} />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}
