"use client";

import type { NormalizedEvaluation } from '../../lib/engine-evaluation';
import { displayScore, evalBarCentipawns } from '../../lib/engine-evaluation';

export function EvalBar({ evaluation, orientation = 'w' }: { evaluation: NormalizedEvaluation | null, orientation?: 'w' | 'b' }) {
  const evalScore = evalBarCentipawns(evaluation);

  if (evalScore === null) return <div role="img" aria-label={evaluation ? displayScore(evaluation) : 'Position evaluation unavailable'} className="w-5 h-full bg-surface rounded-lg border border-white/10" />;

  const fillHeight = (() => {
    if (evaluation?.kind === 'mate') {
      return evaluation.winner === 'white' ? 100 : 0;
    }

    // Convert centipawns to pawns and cap at +/- 5.0
    const pawns = Math.max(-5, Math.min(5, evalScore / 100));

    // Scale linear: 0 -> 50%, 5 -> 100%, -5 -> 0%
    return 50 + (pawns / 5) * 50;
  })();

  const label = evaluation?.kind === 'mate'
    ? displayScore(evaluation).replace(/[+-]/, '')
    : Math.abs(evalScore / 100).toFixed(1);

  return (
    <div role="img" aria-label={`Position evaluation, ${evaluation ? displayScore(evaluation) : 'unavailable'}, from White's perspective`} className={`w-5 h-full bg-[hsl(222,30%,14%)] rounded-lg overflow-hidden flex ${orientation === 'w' ? 'flex-col justify-end' : 'flex-col-reverse justify-end'} border border-white/10 relative select-none shadow-lg`}>
      {/* Dynamic Fill (White portion) */}
      <div 
        className="relative flex w-full justify-center bg-gradient-to-b from-[#e8e8e8] to-[#d0d0d0] transition-[height] duration-300 ease-in-out motion-reduce:transition-none"
        style={{ height: `${fillHeight}%` }}
      >
        {/* Label for white winning: bar is >= 50% so White has the advantage */}
        {fillHeight >= 50 && (
           <span className={`text-[9px] font-mono font-bold absolute ${orientation === 'w' ? 'top-1' : 'bottom-1'} ${fillHeight > 82 ? 'text-[#2a2a2a]' : 'text-transparent'} leading-none`}>
             {label}
           </span>
        )}
      </div>
      
      {/* Label for black winning: bar is < 50% so Black has the advantage */}
      {fillHeight < 50 && (
        <span className={`text-[9px] font-mono font-bold absolute ${orientation === 'w' ? 'bottom-1' : 'top-1'} w-full text-center ${fillHeight < 18 ? 'text-[#ddd]' : 'text-transparent'} leading-none`}>
          {label}
        </span>
      )}
    </div>
  );
}
