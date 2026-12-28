import React from 'react';
import { RosterDialogs } from '../AppOverlays';
import type { AppParts } from './useApp';

/** The two windows to add a bot or a room, or to change who is in a room. */
export const NewBotAndRoom: React.FC<{ app: AppParts }> = ({ app }) => {
    const {
        providerConfigs, bots, isNewBotOpen, setIsNewBotOpen, isNewGroupOpen, setIsNewGroupOpen, groupEditTarget,
        setGroupEditTarget, createBot, createGroup, updateGroupMembers,
    } = app;
    return (
        <RosterDialogs
            newBot={isNewBotOpen ? { open: true, onClose: () => setIsNewBotOpen(false), onCreate: createBot, providers: providerConfigs } : null}
            newGroup={isNewGroupOpen ? {
                open: true,
                onClose: () => { setIsNewGroupOpen(false); setGroupEditTarget(null); },
                onCreate: createGroup,
                onUpdate: updateGroupMembers,
                initialGroup: groupEditTarget,
                bots,
            } : null}
        />
    );
};
