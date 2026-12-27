/** How many tokens an answer may have, per kind of task. Always take the number from here. */
export const TASK_BUDGETS = {
  /** Full chart analysis (multi-timeframe + ensemble + accuracy modes). */
  analysis: 8192,
  /** A later round between several models. Too small, and the last line, with how sure it is, gets cut off. */
  rebuttal: 2560,
  /** Clarification answers (60-100 words). */
  clarification: 400,
  /** Vision/OCR structured report — 6 sections; 1024 truncated mid-field. */
  ocr: 2560,
  /** Large, because some models write their thinking into the answer first. */
  chat: 8192,
  /** Post-mortem report (WIN/LOSS/ENTRY_NOT_HIT sections + the When/do clause). */
  postMortem: 8192,
  /** Must hold a whole skill. */
  skillFormat: 4096,
} as const;
