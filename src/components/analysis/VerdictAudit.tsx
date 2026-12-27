import React from 'react';
import { TradeAnalysis } from '../../types';
import { WaitForConfirmationBanner, WhyAvoidPanel } from './WhyAvoidPanel';

/**
 * Explains a decision: why a trade was declined, or what a watch waits for. It takes parts of the analysis and not a
 * message, because the dock has no message.
 */

/** A directional call the user should not act on yet. */
const WATCH_CONFIDENCES = new Set(['low', 'medium']);

/** Declined or watching, never both. */
const isDeclined = (analysis: TradeAnalysis): boolean => {
    const direction = analysis.direction ?? '';
    return (direction !== 'Long' && direction !== 'Short')
        || (analysis.confidence ?? '').toLowerCase() === 'avoid';
};

const isWatch = (analysis: TradeAnalysis): boolean =>
    !isDeclined(analysis) && WATCH_CONFIDENCES.has((analysis.confidence ?? '').toLowerCase());

/** Is there anything to explain? The places that show this ask first, so that no empty fold appears. */
export const verdictNeedsAudit = (analysis: TradeAnalysis): boolean =>
    isDeclined(analysis) || isWatch(analysis);

/**
 * Shows nothing after an error. This is inside the list of messages, and an error would otherwise remove every message
 * after it.
 */
class AuditBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
    constructor(props: { children: React.ReactNode }) {
        super(props);
        this.state = { failed: false };
    }

    static getDerivedStateFromError(): { failed: boolean } {
        return { failed: true };
    }

    componentDidCatch(error: unknown): void {
        console.warn('[VerdictAudit] suppressed an audit render failure:', error instanceof Error ? error.message : error);
    }

    render(): React.ReactNode {
        return this.state.failed ? null : this.props.children;
    }
}

interface VerdictAuditProps {
    analysis: TradeAnalysis;
    /** A host that renders the verdict inside a chat bubble wants tighter
     *  spacing than one rendering it as a panel. */
    className?: string;
}

const VerdictAudit: React.FC<VerdictAuditProps> = ({
    analysis, className = '',
}) => {
    const declined = isDeclined(analysis);
    const watch = isWatch(analysis);

    if (!declined && !watch) return null;

    return (
        <AuditBoundary>
            <div className={className} data-testid="verdict-audit">
                {declined && <WhyAvoidPanel analysis={analysis} />}
                {watch && <WaitForConfirmationBanner analysis={analysis} />}
            </div>
        </AuditBoundary>
    );
};

export default React.memo(VerdictAudit);
