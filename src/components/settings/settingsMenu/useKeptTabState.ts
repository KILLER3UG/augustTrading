import { useEffect, useState } from 'react';
import { getIdleMotionEnabled, subscribeIdleMotion } from '../../../services/desk/idleMotion';
import { getHarnessSettings, subscribeHarnessSettings } from '../../../utils/harnessSettings';
import type { InstructionTab } from '../CustomInstructionsEditor';

/** What the tabs remember while another tab is open or Settings is closed. */
export const useKeptTabState = () => {
    const [isAdvancedOpen, setIsAdvancedOpen] = useState(false);
    const [activeInstructionTab, setActiveInstructionTab] = useState<InstructionTab>('general');
    const [deskToolsEnabled, setDeskToolsEnabled] = useState(() => getHarnessSettings().deskToolsEnabled);
    const [idleMotionEnabled, setIdleMotionState] = useState(() => getIdleMotionEnabled());
    // Both can also change elsewhere, for example through a card in the chat.
    useEffect(() => subscribeHarnessSettings(next => setDeskToolsEnabled(next.deskToolsEnabled)), []);
    useEffect(() => subscribeIdleMotion(setIdleMotionState), []);
    return {
        isAdvancedOpen, setIsAdvancedOpen,
        activeInstructionTab, setActiveInstructionTab,
        deskToolsEnabled, setDeskToolsEnabled,
        idleMotionEnabled,
    };
};

export type KeptTabState = ReturnType<typeof useKeptTabState>;
