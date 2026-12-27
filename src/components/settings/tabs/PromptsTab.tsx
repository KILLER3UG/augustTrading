// Settings > Prompts, and also Instructions. SettingsMenu says which one is open.
import React from 'react';
import CustomInstructionsEditor from '../CustomInstructionsEditor';
import PromptManager from '../PromptManager';
import type { InstructionTab } from '../CustomInstructionsEditor';
import type { CustomInstructionsMap } from '../../../types/user';
import type { SettingsTab } from '../SettingsMenu';
import type { SettingsTabProps } from './types';

export interface PromptsTabProps extends SettingsTabProps {
    /** Which of the twin nav entries ('prompts' | 'instructions') is active. */
    activeTab: SettingsTab;
    customInstructions: CustomInstructionsMap;
    setCustomInstructions: (instructions: CustomInstructionsMap) => void;
    activeInstructionTab: InstructionTab;
    setActiveInstructionTab: React.Dispatch<React.SetStateAction<InstructionTab>>;
}

const PromptsTab: React.FC<{ tab: PromptsTabProps }> = ({ tab: props }) => {
    const {
        activeTab,
        customInstructions,
        setCustomInstructions,
        activeInstructionTab,
        setActiveInstructionTab,
    } = props;

    return (
        <div className="h-full min-h-0 animate-fade-in flex flex-col">
            {activeTab === 'instructions' ? (
                <div className="flex-1 min-h-[480px] px-8 pb-8 pt-8 lg:px-10">
                    <CustomInstructionsEditor
                        customInstructions={customInstructions}
                        setCustomInstructions={setCustomInstructions}
                        activeTab={activeInstructionTab}
                        onTabChange={setActiveInstructionTab}
                    />
                </div>
            ) : (
                <div className="flex-1 min-h-0">
                    <PromptManager username={props.username} />
                </div>
            )}
        </div>
    );
};

export default PromptsTab;
