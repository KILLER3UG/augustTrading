import React, { useState } from 'react';
import { findProviderPreset } from '../../../services/providers/modelCatalogCore';
import { API_FORMAT_LABELS, type ApiFormat, type ProviderRetryPolicy } from '../../../types/provider';
import { toneClass } from '../../../utils/runStatus';
import { Eye, EyeOff } from '../../shared/Icons';
import SelectMenu from '../../shared/SelectMenu';
import { Field, inputCls, selectTriggerCls } from './fields';
import type { ProviderDraft } from './providerDraft';

const RETRY_POLICY_OPTIONS: { value: ProviderRetryPolicy; label: string }[] = [
    { value: 'default', label: 'Default (10 retries)' },
    { value: 'aggressive', label: 'Aggressive (15 retries)' },
    { value: 'off', label: 'Off (no retry)' },
];

const API_FORMAT_OPTIONS = (['chat_completions', 'messages', 'responses', 'google', 'local_cli'] as const)
    .map(value => ({ value, label: API_FORMAT_LABELS[value] }));

/** Name, address, protocol, retries and key. */
export const ProviderConnectionForm: React.FC<{
    draft: ProviderDraft;
    /** What is wrong with the address, or null. */
    urlError: string | null;
    onChange: (patch: Partial<ProviderDraft>) => void;
}> = ({ draft, urlError, onChange }) => {
    const [showKey, setShowKey] = useState(false);
    const typedId = draft.providerId.trim();
    return (
        <div className="grid grid-cols-1 gap-3.5 rounded-bubble border border-hairline bg-surface-panel/40 p-4 sm:grid-cols-2">
            <Field label="Provider ID" htmlFor="provider-id-field">
                {draft.mode === 'add' ? (
                    <input
                        id="provider-id-field"
                        data-testid="provider-id-input"
                        value={draft.providerId}
                        onChange={e => onChange({ providerId: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '-') })}
                        placeholder="e.g. my-gateway"
                        className={inputCls}
                    />
                ) : (
                    <div
                        data-testid="provider-id-readonly"
                        className="flex h-[34px] items-center rounded-control border border-hairline bg-surface-page/70 px-3 font-mono text-ui-dense text-zinc-400"
                    >
                        {draft.providerId}
                    </div>
                )}
            </Field>

            <Field
                label={<>Display name <span className="normal-case tracking-normal text-zinc-600">· optional</span></>}
                htmlFor="provider-name-field"
            >
                <input
                    id="provider-name-field"
                    data-testid="provider-name-input"
                    value={draft.name}
                    onChange={e => onChange({ name: e.target.value })}
                    placeholder={typedId ? `${typedId} (from Provider ID)` : 'Defaults to the Provider ID'}
                    className={inputCls}
                />
            </Field>

            <Field label="Base URL" htmlFor="provider-url-field" className="sm:col-span-2">
                <input
                    id="provider-url-field"
                    data-testid="provider-url-input"
                    value={draft.baseUrl}
                    onChange={e => onChange({ baseUrl: e.target.value })}
                    placeholder="https://api.example.com/v1"
                    className={inputCls}
                />
                {draft.baseUrl.trim() && urlError !== null && (
                    <p className={`mt-1 text-ui-2xs ${toneClass('negative')}`}>{urlError}</p>
                )}
            </Field>

            <Field label="API protocol">
                <SelectMenu
                    value={draft.apiFormat}
                    onChange={val => onChange({ apiFormat: val as ApiFormat })}
                    options={API_FORMAT_OPTIONS}
                    aria-label="API protocol"
                    triggerClassName={selectTriggerCls}
                />
            </Field>

            <Field label="Retry policy">
                <SelectMenu
                    value={draft.retryPolicy}
                    onChange={val => onChange({ retryPolicy: val as ProviderRetryPolicy })}
                    options={RETRY_POLICY_OPTIONS}
                    aria-label="Retry policy"
                    triggerClassName={selectTriggerCls}
                />
            </Field>

            <Field label="API key" htmlFor="provider-key-field" className="sm:col-span-2">
                <div className="flex items-center gap-1.5">
                    <input
                        id="provider-key-field"
                        data-testid="provider-key-input"
                        type={showKey ? 'text' : 'password'}
                        value={draft.apiKey}
                        onChange={e => onChange({ apiKey: e.target.value })}
                        placeholder={findProviderPreset(draft.presetId)?.requiresKey === false ? 'Not needed for a local server' : 'sk-...'}
                        autoComplete="off"
                        className={inputCls}
                    />
                    <button
                        type="button"
                        onClick={() => setShowKey(v => !v)}
                        aria-label={showKey ? 'Hide API key' : 'Show API key'}
                        data-testid="provider-key-toggle"
                        className="flex h-[34px] w-9 shrink-0 items-center justify-center rounded-control border border-hairline bg-surface-page text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                    >
                        {showKey ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
                    </button>
                </div>
            </Field>
        </div>
    );
};
