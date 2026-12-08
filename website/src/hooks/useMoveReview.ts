import { useState, useCallback } from 'react';
import type { GradedMove, MoveGrade } from '../types/grades';
import type { NormalizedEvaluation } from '../lib/engine-evaluation';

export function useMoveReview() {
  const [gradeMap, setGradeMap] = useState<Map<number, GradedMove>>(new Map());
  const [evalGraphData, setEvalGraphData] = useState<(NormalizedEvaluation | null)[]>([]);

  const recordPositionEval = useCallback((evaluation: NormalizedEvaluation | null, ply: number) => {
    setEvalGraphData(prev => {
      const next = prev.slice();
      while (next.length < ply) next.push(null);
      next[ply] = evaluation;
      return next;
    });
  }, []);

  const setMoveGrade = useCallback((moveIndex: number, grade: MoveGrade, loss: number, metadata?: { hintLevelUsed?: 0 | 1 | 2 | 3 }) => {
    setGradeMap(prev => {
      const next = new Map(prev);
      next.set(moveIndex, { moveIndex, grade, delta: -loss, hintLevelUsed: metadata?.hintLevelUsed });
      return next;
    });
  }, []);

  const resetGrades = useCallback(() => {
    setGradeMap(new Map());
    setEvalGraphData([]);
  }, []);

  const truncateReviews = useCallback((ply: number) => {
    setGradeMap(prev => new Map([...prev].filter(([index]) => index < ply)));
    setEvalGraphData(prev => prev.slice(0, ply + 1));
  }, []);

  const grades: GradedMove[] = Array.from(gradeMap.values());

  return { grades, evalGraphData, recordPositionEval, setMoveGrade, resetGrades, truncateReviews };
}
