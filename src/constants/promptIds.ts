/**
 * The ids of all prompts, without their texts. `promptRegistry.ts` has the texts, which are too large for the part of
 * the app that loads first. `check-contracts.cjs` makes sure both have the same ids.
 */
export const PROMPT_REGISTRY_IDS: readonly string[] = [
    'analysis.master',
    'analysis.compact',
    'analysis.risk_rules',
    'analysis.memory_enforcement',
    'strategy.summarize_pdf',
    'notebook.chat_note',
    'strategy.ocr_page',
    'learning.settlement_reflection',
    'learning.post_mortem_diagnosis',
];

/** Whether `id` names a prompt the Settings tab can edit and a call site resolves. */
export const isRegisteredPromptId = (id: string): boolean => PROMPT_REGISTRY_IDS.includes(id);
