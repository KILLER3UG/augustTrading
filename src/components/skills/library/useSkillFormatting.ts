import { useMemo, useState } from 'react';
import type { SkillFile } from '../../../services/learning/skills/skillFiles';
import { rewriteSkillWithModel } from '../../../services/learning/skills/reformatSkill';
import type { ProviderConfig } from '../../../types/provider';
import { errorText, type LibraryNote } from './libraryText';

export interface SkillFormatting {
    /** False without a usable model; the format buttons are then off. */
    available: boolean;
    formatting: boolean;
    formatWithModel: () => Promise<void>;
}

/** Lets a model rewrite the open skill into the SKILL.md format. `formatModel` is `provider::model`. */
export const useSkillFormatting = (
    current: SkillFile | null,
    providers: ProviderConfig[],
    formatModel: string,
    setNote: (note: LibraryNote) => void,
    refresh: () => void,
): SkillFormatting => {
    const [formatting, setFormatting] = useState(false);

    const formatConfig = useMemo<ProviderConfig | null>(() => {
        if (!formatModel) return null;
        const [providerId, ...rest] = formatModel.split('::');
        const model = rest.join('::');
        const provider = providers.find(p => p.id === providerId);
        if (!provider) return null;
        if (model && !provider.models.includes(model)) return null;
        return model ? { ...provider, selectedModel: model } : provider;
    }, [providers, formatModel]);

    const formatWithModel = async (): Promise<void> => {
        if (!current || !formatConfig || formatting) return;
        setFormatting(true);
        setNote({ kind: 'ok', text: `Reformatting "${current.name}" with ${formatConfig.selectedModel || 'the selected model'}…` });
        try {
            const result = await rewriteSkillWithModel({ slug: current.slug, config: formatConfig });
            setNote({ kind: result.ok ? 'ok' : 'error', text: result.message });
            if (result.ok) refresh();
        } catch (err) {
            setNote({ kind: 'error', text: `Could not reformat: ${errorText(err)}` });
        } finally {
            setFormatting(false);
        }
    };

    return { available: formatConfig !== null, formatting, formatWithModel };
};
