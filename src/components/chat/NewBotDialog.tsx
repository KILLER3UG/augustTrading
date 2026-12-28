/** The window for a new bot: picture, name, title, description, instructions, and its provider and model. */

import React, { useEffect, useState } from 'react';
import type { AgentBot } from '../../services/agents/agentRoster';
import type { ProviderConfig } from '../../types/provider';
import { findProviderById, isProviderReady } from '../../utils/providerUtils';
import { ModalShell } from '../shared/ModalShell';
import { SurfaceTitle } from '../ui/SurfaceTitle';
import AdvancedOptions from './newBot/AdvancedOptions';
import AvatarPicker, { avatarOf, FIRST_AVATAR, type AvatarChoice } from './newBot/AvatarPicker';

export interface NewBotDialogProps {
    open: boolean;
    onClose: () => void;
    onCreate: (bot: Omit<AgentBot, 'id' | 'createdAt'>) => void;
    providers: ProviderConfig[];
}

const firstReadyProviderId = (providers: ProviderConfig[]): string =>
    providers.find(isProviderReady)?.id ?? providers[0]?.id ?? '';

const FIELD = 'w-full rounded-control border border-hairline bg-surface-panel px-3 py-2 text-ui-caption text-zinc-100 placeholder-zinc-600 outline-none focus:border-line';

const Field: React.FC<{ id: string; label: string; children: React.ReactNode }> = ({ id, label, children }) => (
    <div>
        <label htmlFor={id} className="mb-1 block text-ui-sm font-semibold text-zinc-300">{label}</label>
        {children}
    </div>
);

export const NewBotDialog: React.FC<NewBotDialogProps> = ({ open, onClose, onCreate, providers }) => {
    const [name, setName] = useState('');
    const [title, setTitle] = useState('');
    const [description, setDescription] = useState('');
    const [avatar, setAvatar] = useState<AvatarChoice>(FIRST_AVATAR);
    const [customPrompt, setCustomPrompt] = useState('');
    const [providerId, setProviderId] = useState(() => firstReadyProviderId(providers));
    const [modelId, setModelId] = useState('');
    const [advancedOpen, setAdvancedOpen] = useState(false);
    const [isIsolated, setIsIsolated] = useState(false);

    const provider = findProviderById(providers, providerId) ?? providers[0];
    // The provider's own choice, until the trader picks one here.
    const effectiveModel = modelId && provider?.models.includes(modelId)
        ? modelId
        : provider?.selectedModel || provider?.models[0] || '';

    useEffect(() => {
        if (open) {
            setName(''); setTitle(''); setDescription('');
            // The pixel figure is kept from the last time.
            setAvatar(({ pixelRole }) => ({ ...FIRST_AVATAR, pixelRole }));
            setCustomPrompt('');
            setProviderId(firstReadyProviderId(providers));
            setModelId('');
        }
    }, [open]);

    const canCreate = name.trim().length > 0 && provider && effectiveModel.length > 0;

    const create = (): void => {
        if (!canCreate || !provider) return;
        onCreate({
            name: name.trim(),
            title: title.trim() || undefined,
            description: description.trim() || undefined,
            providerId: provider.id,
            modelId: effectiveModel,
            memoryScope: isIsolated ? 'isolated' : 'global',
            customPrompt: customPrompt.trim() || undefined,
            avatar: avatarOf(avatar),
        });
        onClose();
    };

    return (
        <ModalShell
            open={open}
            onClose={onClose}
            ariaLabel="New Bot"
            closeLabel="Close new bot dialog"
            panelClassName="max-h-[92vh] max-w-lg overflow-y-auto"
            panelTestId="new-bot-dialog"
            header={(
                <>
                    <SurfaceTitle size="dialog">New Bot</SurfaceTitle>
                    <p className="mt-1 text-ui-sm leading-snug text-zinc-500">
                        A named teammate with its own memory, skills, and chat. It can message your other agents.
                    </p>
                </>
            )}
            actions={(
                <button
                    type="button"
                    onClick={create}
                    disabled={!canCreate}
                    data-testid="create-bot"
                    className="rounded-control bg-zinc-200 px-4 py-2 text-ui-caption font-bold text-zinc-900 hover:bg-white disabled:cursor-not-allowed disabled:opacity-40"
                >
                    Create Bot
                </button>
            )}
        >
            <AvatarPicker choice={avatar} name={name.trim() || 'New Bot'} onChange={change => setAvatar(prev => ({ ...prev, ...change }))} />

            <div className="mt-5 space-y-3">
                <Field id="bot-name" label="Name">
                    <input
                        id="bot-name"
                        value={name}
                        onChange={e => setName(e.target.value)}
                        placeholder="inbox-triage"
                        data-testid="bot-name"
                        className={FIELD}
                    />
                </Field>
                <Field id="bot-title" label="Title">
                    <input id="bot-title" value={title} onChange={e => setTitle(e.target.value)} placeholder="Inbox Triage" className={FIELD} />
                </Field>
                <Field id="bot-desc" label="Description">
                    <textarea
                        id="bot-desc"
                        value={description}
                        onChange={e => setDescription(e.target.value)}
                        placeholder="What should this Bot help with?"
                        rows={3}
                        className={`resize-none ${FIELD}`}
                    />
                </Field>

                {/* What the bot should do. Empty means a general analyst. */}
                <div className="space-y-3 rounded-control border border-hairline bg-surface-panel/50 p-3">
                    <div>
                        <span className="mb-1 block text-ui-dense font-semibold text-zinc-500">Trader instructions</span>
                        <textarea
                            value={customPrompt}
                            onChange={e => setCustomPrompt(e.target.value)}
                            placeholder="Leave empty for the general-analyst default (full market analysis, web + tools)"
                            rows={3}
                            data-testid="bot-instructions"
                            className="w-full resize-y rounded-control border border-hairline bg-surface-panel px-3 py-2 text-ui-sm leading-relaxed text-zinc-100 placeholder-zinc-600 outline-none focus:border-line"
                        />
                        <p className="mt-1 text-ui-dense leading-snug text-zinc-600">
                            Used as the bot persona wherever it answers. Empty means the general-analyst default.
                        </p>
                    </div>
                </div>

                <button
                    type="button"
                    onClick={() => setAdvancedOpen(v => !v)}
                    aria-expanded={advancedOpen}
                    className="flex items-center gap-1.5 text-ui-sm font-semibold text-zinc-400 hover:text-zinc-200"
                >
                    {advancedOpen ? '▾' : '▸'} Advanced
                </button>
                {advancedOpen && (
                    <AdvancedOptions
                        providers={providers}
                        providerId={providerId}
                        onProvider={setProviderId}
                        models={provider?.models ?? []}
                        modelId={effectiveModel}
                        onModel={setModelId}
                        isIsolated={isIsolated}
                        onIsolated={setIsIsolated}
                    />
                )}
            </div>
        </ModalShell>
    );
};

export default NewBotDialog;
