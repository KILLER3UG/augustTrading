/** The skill library, to read and edit. */

import React, { useEffect, useState } from 'react';
import type { LoggedTrade } from '../../types';
import type { ProviderConfig } from '../../types/provider';
import SkillLibrary from '../skills/SkillLibrary';
import { consumePendingSkillOpen } from '../chat/skillDeepLink';

import { SurfaceTitle } from '../ui/SurfaceTitle';
interface StrategyStudioProps {
    trades?: LoggedTrade[];
    username?: string;
    currentRegime?: string;
    memoryConfig?: ProviderConfig | null;
    onClose?: () => void;
    /** Configured providers, for the format-with-model resolution. */
    providers?: ProviderConfig[];
    /** The model that formats a skill, `providerId::modelId`: the one chosen in the composer. */
    formatModel?: string;
}

/** Which skill a link asked for, also when it came before this page was open. */
const StrategyStudio: React.FC<StrategyStudioProps> = ({
    providers, formatModel,
}) => {
    const [deepLink, setDeepLink] = useState<string | null>(() => consumePendingSkillOpen());

    useEffect(() => {
        const onOpenSkill = (e: Event): void => {
            const slug = (e as CustomEvent<{ slug?: string }>).detail?.slug;
            if (slug) setDeepLink(slug);
        };
        window.addEventListener('august:open-skill', onOpenSkill);
        return () => window.removeEventListener('august:open-skill', onOpenSkill);
    }, []);

    return (
        <div className="flex h-full min-h-0 flex-col bg-surface-page px-5 py-4 text-zinc-100" data-testid="studio-view">
            <header className="mb-3 shrink-0">
                <SurfaceTitle>Skills</SurfaceTitle>
                <p className="text-ui-dense text-zinc-500">
                    Reusable trading playbooks and procedures August can open on demand.
                </p>
            </header>
            <div className="min-h-0 flex-1">
                <SkillLibrary
                    initialSlug={deepLink}
                    providers={providers}
                    formatModel={formatModel}
                />
            </div>
        </div>
    );
};

export default StrategyStudio;
