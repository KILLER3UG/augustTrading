/** Texts about closed trades: the insight of one trade, and the review of all of them. */

import type { LoggedTrade, TradeSummary } from '../../types';
import type { ProviderConfig } from '../../types/provider';
import { sanitizeAIResponse } from '../../utils/sanitizers';
import { buildTradeInsightBrief, compactInsightForPatternMemory } from '../../utils/tradeInsightBrief';
import { sendChatRequest } from './GenericProviderService';
import { extractReview, REVIEW_HEADINGS } from './reviewText';

const TEMPERATURE = 0.25;
const INSIGHT_TOKENS = 700;
/** High, so that the review still fits after long thinking. */
const REVIEW_TOKENS = 8192;

const insightPrompt = (trade: LoggedTrade): string => `You are a Master Trading Strategist writing a short post-trade insight — the same forensic standard as a post-mortem debate, in one dense paragraph (not a transcript).

**Outcome to explain: ${trade.outcome || 'UNKNOWN'}**

Diagnose *why* this trade won, lost, or missed entry. Use only the facts below. Do not invent prices or chart events that are not stated. Prefer crypto % / $ language (never "pips").

**Required contents (max ~180 words, complete sentences):**
1. Header facts: outcome, direction, confidence, family/strategy, entry / SL / TP
2. Causal diagnosis: the technical or execution reason for the outcome (not luck-speak)
3. One IF [condition] THEN [action] rule the desk should apply next time
4. Flags when present: [MISSED WIN - TIGHT SL], [150% ZONE BREACH]

**Trade facts:**
${buildTradeInsightBrief(trade)}
`;

/** Why the trade was won, lost or not entered. */
export const summarizeTrade = async (config: ProviderConfig, trade: LoggedTrade): Promise<string> => {
    const messages = [{ role: 'user' as const, content: insightPrompt(trade) }];
    const text = await sendChatRequest(config, messages, { temperature: TEMPERATURE, maxTokens: INSIGHT_TOKENS });
    return sanitizeAIResponse(text || 'Summary generation failed.');
};

const reviewPrompt = (summaries: TradeSummary[], charLimit: number): string => `
You are a Pattern Recognition Engine.

You MUST output a summary using EXACTLY the following headings and order:

${REVIEW_HEADINGS.join('\n')}

**SPECIAL ATTENTION REQUIRED:**
- **Missed Win Analysis**: Count "[MISSED WIN - TIGHT SL]" trades. Calculate what % of losses were avoidable. Recommend SL adjustments.
- **Extended SL Zone Breach Analysis**: Count "[150% ZONE BREACH]" trades. Were these bad entries or failed thesis?
- **Pattern Family Performance**: Compare Family A/B/C/Omega win rates. Identify best/worst performing families.
- **Confidence Calibration**: Compare High/Medium/Low confidence win rates. Are confidence ratings accurate?

RULES:
- All headings MUST appear exactly as written.
- If a section has no evidence, write exactly "None." (the notebook will drop empty product sections).
- Do not copy or restate skills/*.md or rules/recurring-mistakes.md — point at them in Actionable Rules instead.
- No new headings, no removed headings, no reordering.
- Output must be ~${charLimit} characters.
- Output must be ONE continuous text block.

Analyze the ${summaries.length} historical trades below and generate the summary:

${summaries.map(s => `- ${compactInsightForPatternMemory(s.summaryText)}`).join('\n')}

Return ONLY the structured summary.
`;

const NO_THINKING = 'CRITICAL: Do NOT output any reasoning, thinking, or planning. Start your reply directly with the heading "Executive Summary" and output ONLY the structured summary.';

/** The review of all closed trades, for the memory. */
export const generateFinalSummary = async (config: ProviderConfig, summaries: TradeSummary[], charLimit: number): Promise<string> => {
    const prompt = reviewPrompt(summaries, charLimit);
    for (const content of [prompt, `${prompt}\n\n${NO_THINKING}`]) {
        const answer = await sendChatRequest(config, [{ role: 'user', content }], { maxTokens: REVIEW_TOKENS, temperature: TEMPERATURE });
        const text = sanitizeAIResponse(answer || '');
        const review = extractReview(text);
        if (review) return review;
        console.warn('[FinalSummary] No review in the answer (snippet):', text.slice(0, 400));
    }
    return 'The AI returned its reasoning instead of a structured pattern-memory summary. Regenerate the review to try again.';
};
