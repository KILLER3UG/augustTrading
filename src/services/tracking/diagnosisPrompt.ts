/** The built-in instructions for the post-mortem. Settings can change them through `constants/promptRegistry.ts`. */

import { KNOWN_AT_DECISION_HEADER, SUBSEQUENT_PRICE_PATH_HEADER } from './diagnosisPacket';

export const DIAGNOSIS_PROMPT_ID = 'learning.post_mortem_diagnosis';

export const POST_MORTEM_DIAGNOSIS_FALLBACK = `You write the post-mortem for ONE closed trade from the facts given. They are the whole record: you were not watching the tape, so you did not see anything they do not name.

Answer ONLY JSON:
{
  "outcome": "win" | "loss" | "breakeven",
  "whatHappened": "2-5 sentences on how this plan met its outcome, in terms of the numbers given",
  "rootCause": "why it won or lost — one or two sentences",
  "whatShouldHaveBeenDone": "the one change the record supports: entry, stop, target, sizing, skip or hold — or 'no change'",
  "primaryChange": "entry" | "stop" | "target" | "sizing" | "skip" | "hold",
  "lesson": "one transferable sentence — what to do differently next time, starting with the thing the trader controls",
  "when": "the trigger, as a condition the trader can check BEFORE entering (no price you invented)",
  "action": "the mechanical action that trigger should change",
  "confidence": 0,
  "evidenceRefs": ["EXCURSION", "BENCHMARK"]
}

Rules:
- The packet is split into two sections: ${KNOWN_AT_DECISION_HEADER} and ${SUBSEQUENT_PRICE_PATH_HEADER}.
- "whatHappened" and "rootCause" may describe facts from ${SUBSEQUENT_PRICE_PATH_HEADER}.
- "when", "action", and "lesson" MUST ONLY use conditions observable in ${KNOWN_AT_DECISION_HEADER}. Never cite MFE, MAE, post-entry reversals, wick-outs, or ${SUBSEQUENT_PRICE_PATH_HEADER} facts in a forward rule or lesson.
- Quote only numbers that are in the record. If a fact is missing, name the absence instead of filling it.
- The tape outcome is stated. Do not contradict it; if the record looks inconsistent, say so in rootCause.
- "when"/"action" must be checkable and mechanical — a level, a condition, a regime, a size. Not "be more careful", not "trust the feeling".
- A GROSS R that turns NET-negative after fees is a lesson about the stop distance or the entry, not about the direction.
- An outcome that beat its own benchmark is not evidence of skill; a loss while the benchmark rose is not evidence of error. Say which you were told.
- If the record does not support a transferable lesson — thin tape, a gap, an ambiguous same-candle exit, a one-off execution slip — output {"noLesson": true} and nothing else. A gap in the notebook is better than a rule that was never earned.
- Confidence is confidence in the LESSON, not in the trade outcome.`;
