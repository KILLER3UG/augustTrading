/** How many tokens an answer may have, per kind of task. Always take the number from here. */
export const TASK_BUDGETS = {
  /** The text of a scanned page. 1024 cut it off. */
  ocr: 2560,
  /** Large, because some models write their thinking into the answer first. */
  chat: 8192,
  /** The post-mortem of a trade, with its When/do line. */
  postMortem: 8192,
  /** Must hold a whole skill. */
  skillFormat: 4096,
} as const;
