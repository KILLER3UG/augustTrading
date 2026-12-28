/** Checks the reflection that a model writes about a closed trade. */

import { z } from 'zod';
import { isRecord } from '../utils/isRecord';

/** The same as in `validateIfThen`, or a rule that passes here would be refused later. */
const CLAUSE_MIN_LENGTH = 12;

/** Cut and not refused: one long sentence is no reason to lose the reflection. */
const text = (min: number, max: number) =>
  z.preprocess(value => (typeof value === 'string' ? value.slice(0, max) : value), z.string().min(min));

/**
 * The fields that the notebook reads, with its limits: `extractLessonFromPostMortem` needs a lesson of 10 characters,
 * and `parseLessonClauses` keeps 240 of each side of the rule.
 */
const SettlementReflectionSchema = z.object({
  whatHappened: text(20, 1200),
  lesson: text(10, 400),
  when: text(CLAUSE_MIN_LENGTH, 240),
  action: text(CLAUSE_MIN_LENGTH, 240),
});

export type SettlementReflection = z.infer<typeof SettlementReflectionSchema>;

/** Null when it isn't readable, and when the model says that there is no lesson (`{"noLesson": true}`). */
export const parseSettlementReflection = (raw: unknown): SettlementReflection | null => {
  const reflection = isRecord(raw) ? raw.reflection ?? raw : raw;
  if (isRecord(reflection) && [true, 'true', 'yes'].includes(reflection.noLesson as boolean)) return null;
  const result = SettlementReflectionSchema.safeParse(reflection);
  return result.success ? result.data : null;
};
