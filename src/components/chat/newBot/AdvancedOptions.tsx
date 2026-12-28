import type { FC } from 'react';
import type { ProviderConfig } from '../../../types/provider';
import { formatModelDisplayName, isProviderReady } from '../../../utils/providerUtils';
import { SelectMenu } from '../../shared/SelectMenu';

interface AdvancedOptionsProps {
    providers: ProviderConfig[];
    providerId: string;
    onProvider: (id: string) => void;
    /** The models of the chosen provider. */
    models: readonly string[];
    modelId: string;
    onModel: (id: string) => void;
    /** The bot thinks from its own notes only, not from the shared notebook. */
    isIsolated: boolean;
    onIsolated: (isIsolated: boolean) => void;
}

const AdvancedOptions: FC<AdvancedOptionsProps> = ({ providers, providerId, onProvider, models, modelId, onModel, isIsolated, onIsolated }) => (
    <div className="space-y-3 rounded-control border border-hairline bg-surface-panel/50 p-3">
        <div>
            <span className="mb-1 block text-ui-dense font-semibold text-zinc-500">Shared notebook</span>
            <label className="flex items-start gap-2 text-ui-sm text-zinc-300">
                <input type="checkbox" checked={isIsolated} data-testid="bot-memory-isolated"
                    onChange={e => onIsolated(e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 accent-zinc-300" />
                <span>Isolate this bot from the shared book
                    <span className="block text-ui-dense text-zinc-500">
                        By default a bot reads the notebook the analysts read, and what it
                        learns can surface for others. An isolated bot thinks from its own
                        notes only.
                    </span>
                </span>
            </label>
        </div>
        <div>
            <span className="mb-1 block text-ui-dense font-semibold text-zinc-500">Provider</span>
            <SelectMenu
                aria-label="Provider"
                data-testid="bot-provider"
                value={providerId}
                onChange={onProvider}
                options={providers.filter(isProviderReady).map(p => ({ value: p.id, label: p.name }))}
                triggerClassName="w-full rounded-control border border-hairline bg-surface-panel px-3 py-2 text-ui-caption hover:bg-zinc-800"
            />
        </div>
        <div>
            <span className="mb-1 block text-ui-dense font-semibold text-zinc-500">Model</span>
            <SelectMenu
                aria-label="Model"
                data-testid="bot-model"
                value={modelId}
                onChange={onModel}
                options={models.map(m => ({ value: m, label: formatModelDisplayName(m) }))}
                triggerClassName="w-full rounded-control border border-hairline bg-surface-panel px-3 py-2 text-ui-caption hover:bg-zinc-800"
            />
        </div>
        <p className="text-ui-dense leading-snug text-zinc-600">
            The bot thinks with this model. Give two bots different models to keep their chats separate.
        </p>
    </div>
);

export default AdvancedOptions;
