/**
 * The question with up to three buttons below an answer, from the tool `suggest_next`. Shown only below the newest
 * answer. `reply` sends the button's text, and `watch` sets a price alert. No button can place an order.
 */

export interface NextStepOption {
    label: string;
    kind: 'reply' | 'watch';
    /** reply: the message sent (defaults to the label). */
    text?: string;
    /** watch: the level and its symbol. */
    symbol?: string;
    price?: number;
}

export interface NextSteps {
    question: string;
    options: NextStepOption[];
}

export const NEXT_STEPS_MARK = 'NEXT_STEPS:';
export const NEXT_STEP_MAX_OPTIONS = 3;
export const NEXT_STEP_QUESTION_MAX = 120;
export const NEXT_STEP_LABEL_MAX = 28;

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export const parseNextStepsArgs = (
    args: Record<string, unknown>,
    defaultSymbol?: string,
): { ok: true; steps: NextSteps } | { ok: false; error: string } => {
    const question = str(args.question).slice(0, NEXT_STEP_QUESTION_MAX);
    if (question.length < 3) return { ok: false, error: 'question is required (one short decision, ≤120 chars)' };
    const raw = Array.isArray(args.options) ? args.options : [];
    const options: NextStepOption[] = [];
    for (const o of raw.slice(0, NEXT_STEP_MAX_OPTIONS)) {
        if (!o || typeof o !== 'object') continue;
        const r = o as Record<string, unknown>;
        const label = str(r.label).slice(0, NEXT_STEP_LABEL_MAX);
        if (!label) continue;
        if (r.kind === 'watch') {
            const price = Number(r.price);
            const symbol = (str(r.symbol) || defaultSymbol || '').toUpperCase();
            if (!(price > 0) || !symbol) return { ok: false, error: `option "${label}": a watch needs price > 0 and a symbol` };
            options.push({ label, kind: 'watch', symbol, price });
        } else {
            const text = str(r.text).slice(0, 400);
            options.push({ label, kind: 'reply', ...(text ? { text } : {}) });
        }
    }
    if (options.length === 0) return { ok: false, error: 'options: 1-3 buttons, each {label, kind: reply|watch, text? | symbol?+price}' };
    return { ok: true, steps: { question, options } };
};

export const nextStepsContent = (steps: NextSteps): string =>
    `${NEXT_STEPS_MARK}${JSON.stringify(steps)}\nShown to the trader as buttons under your reply. Do not repeat the question or list the options in your prose.`;

/** Read a stored `suggest_next` payload back. Null when it is not one. */
export const nextStepsFromPayloadText = (text: string): NextSteps | null => {
    const i = text.indexOf(NEXT_STEPS_MARK);
    if (i === -1) return null;
    const line = text.slice(i + NEXT_STEPS_MARK.length).split('\n')[0];
    try {
        const parsed = JSON.parse(line) as NextSteps;
        if (!parsed || typeof parsed.question !== 'string' || !Array.isArray(parsed.options) || parsed.options.length === 0) return null;
        return parsed;
    } catch {
        return null;
    }
};
