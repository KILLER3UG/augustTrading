/** A failed turn, with the provider's own message. The same for all chats. */
import React from 'react';

import { TONE } from '../../utils/runStatus';
interface ChatFailureRowProps {
    /** The real failure text, as the transport reported it. */
    error: string;
}

const ChatFailureRow: React.FC<ChatFailureRowProps> = ({ error }) => (
    <div
        data-testid="chat-error-row"
        className={`w-full max-w-full rounded-card border ${TONE.negative.softBorder} ${TONE.negative.faintSurface} px-4 py-3 text-ui-sm leading-relaxed ${TONE.negative.ink}`}
    >
        <span className={`mb-1 block font-figure text-ui-2xs first-letter:uppercase ${TONE.negative.mutedText}`}>
            request failed
        </span>
        {error}
    </div>
);

export default React.memo(ChatFailureRow);
