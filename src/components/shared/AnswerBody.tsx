/**
 * How a model's answer looks, with lists and tables, everywhere in the app. The trader's own messages look like the
 * rest of the app.
 */
import React from 'react';
import { FadingText } from './chatChips';

interface AnswerBodyProps {
    /** The answer text, as the model wrote it. */
    text: string;
    /** The answer is still arriving. */
    streaming?: boolean;
    /** Extra classes for the wrapper. */
    className?: string;
    /** Reports live adaptive-drip reveal progress for synchronized turn-end handoff. */
    onRevealProgress?: (revealedLen: number, totalLen: number) => void;
}

const AnswerBody: React.FC<AnswerBodyProps> = ({ text, streaming, className, onRevealProgress }) => (
    <FadingText
        text={text}
        streaming={!!streaming}
        onRevealProgress={onRevealProgress}
        // `font-reading` is the style for longer text. It uses the app's own font. Code and tables keep theirs.
        className={`font-reading text-zinc-200 ${className ?? ''}`}
    />
);

export default React.memo(AnswerBody);
