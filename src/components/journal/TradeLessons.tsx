import React, { useMemo } from 'react';
import { learningFedByTrade } from '../../services/learning/tradeRules/candidateLessons';
import { QUADRANT_LABELS } from '../../services/learning/tradeRules/quadrant';
import { SectionLabel } from '../ui/SectionLabel';

/**
 * What this trade taught the app (open-items O-77). The review loop turns a
 * closed trade into a candidate lesson and, once the trader confirms it, a
 * standing rule with a TTL; both cite the trade by id. This reads them back
 * so the Journal answers "did this trade change anything?" — and says so
 * plainly when it did not. Skills carry no trade link (a skill is a document,
 * not a ledger), so they are deliberately not claimed here.
 */
export const TradeLessons: React.FC<{ tradeId: string; username?: string }> = ({ tradeId, username }) => {
    const { lessons, rules } = useMemo(() => learningFedByTrade(tradeId, username), [tradeId, username]);
    return (
        <section className="mt-10" data-testid="trade-lessons">
            <h3 className="text-ui-base font-semibold text-zinc-100 tracking-tight">What this taught the app</h3>
            {lessons.length === 0 && rules.length === 0 ? (
                <p className="mt-3 text-ui-sm leading-relaxed text-zinc-500" data-testid="trade-lessons-none">
                    Nothing yet. A closed trade becomes a candidate lesson when its review finds a pattern; a lesson becomes a
                    standing rule only when you confirm it.
                </p>
            ) : (
                <div className="mt-3 space-y-4">
                    {lessons.length > 0 && (
                        <div>
                            <SectionLabel as="h4" className="mb-1.5">Lessons it fed</SectionLabel>
                            <ul className="space-y-2">
                                {lessons.map(lesson => (
                                    <li key={lesson.id} className="rounded-control border border-hairline bg-surface-panel/50 px-3 py-2" data-testid="trade-lesson">
                                        <p className="text-ui-sm leading-relaxed text-zinc-200">{lesson.lesson}</p>
                                        <p className="mt-1 text-ui-xs text-zinc-500">
                                            {QUADRANT_LABELS[lesson.quadrant] ?? lesson.quadrant} · {lesson.tradeIds.length} {lesson.tradeIds.length === 1 ? 'trade' : 'trades'}
                                            {lesson.promotedRuleId ? ' · became a rule' : ' · candidate, not a rule'}
                                        </p>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}
                    {rules.length > 0 && (
                        <div>
                            <SectionLabel as="h4" className="mb-1.5">Rules it shaped</SectionLabel>
                            <ul className="space-y-2">
                                {rules.map(rule => (
                                    <li key={rule.id} className="rounded-control border border-hairline bg-surface-panel/50 px-3 py-2" data-testid="trade-rule">
                                        <p className="text-ui-sm text-zinc-200">{rule.title}</p>
                                        <p className="mt-1 text-ui-xs text-zinc-500">
                                            When {rule.when} → {rule.action} · {rule.status === 'active' ? 'active' : `expired${rule.expiredReason ? ` (${rule.expiredReason})` : ''}`}
                                        </p>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}
                    <p className="text-ui-xs text-zinc-500">Learning → Lessons holds the full record.</p>
                </div>
            )}
        </section>
    );
};
