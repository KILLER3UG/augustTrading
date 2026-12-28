import type { FC } from 'react';
import type { McpTransport } from '../../../utils/mcpClientCore';
import { SectionLabel } from '../../ui/SectionLabel';
import type { ServerDraft } from './serverDraft';
import { FIELD, PRIMARY, QUIET } from './styles';

interface McpServerFormProps {
    draft: ServerDraft;
    busy: boolean;
    onChange: (draft: ServerDraft) => void;
    onSave: () => void;
    onCancel: () => void;
}

/** A new server, or a change to a saved one. */
const McpServerForm: FC<McpServerFormProps> = ({ draft, busy, onChange, onSave, onCancel }) => {
    const set = (change: Partial<ServerDraft>): void => onChange({ ...draft, ...change });
    return (
        <div className="mt-3 rounded-control border border-hairline bg-surface-page/60 p-3" data-testid="mcp-server-form">
            <div className="grid gap-2 sm:grid-cols-2">
                <SectionLabel as="label">
                    Name
                    <input
                        className={`${FIELD} mt-1`}
                        value={draft.name}
                        onChange={e => set({ name: e.target.value })}
                        placeholder="Local files"
                    />
                </SectionLabel>
                <SectionLabel as="label">
                    Transport
                    <select
                        className={`${FIELD} mt-1`}
                        value={draft.transport}
                        onChange={e => set({ transport: e.target.value as McpTransport })}
                    >
                        <option value="stdio">stdio</option>
                        <option value="http">HTTP /mcp</option>
                    </select>
                </SectionLabel>
            </div>

            {draft.transport === 'stdio' ? (
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                    <SectionLabel as="label">
                        Command
                        <input
                            className={`${FIELD} mt-1`}
                            value={draft.command}
                            onChange={e => set({ command: e.target.value })}
                            placeholder="node"
                        />
                    </SectionLabel>
                    <SectionLabel as="label">
                        Arguments
                        <input
                            className={`${FIELD} mt-1`}
                            value={draft.args}
                            onChange={e => set({ args: e.target.value })}
                            placeholder="/path/to/server.js"
                        />
                    </SectionLabel>
                </div>
            ) : (
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                    <SectionLabel as="label">
                        URL
                        <input
                            className={`${FIELD} mt-1`}
                            value={draft.url}
                            onChange={e => set({ url: e.target.value })}
                            placeholder="https://host/mcp"
                        />
                    </SectionLabel>
                    <SectionLabel as="label">
                        Bearer token
                        <input
                            className={`${FIELD} mt-1`}
                            type="password"
                            value={draft.token}
                            onChange={e => set({ token: e.target.value })}
                            placeholder="leave blank to keep"
                        />
                    </SectionLabel>
                </div>
            )}

            {draft.transport === 'stdio' && (
                <label className="mt-2 block text-ui-2xs text-zinc-500">
                    Env (KEY=value per line, stdio)
                    <textarea
                        className={`${FIELD} mt-1 min-h-[48px] font-mono`}
                        value={draft.env}
                        onChange={e => set({ env: e.target.value })}
                        placeholder={draft.id ? 'API_KEY=… (leave blank to keep)' : 'API_KEY=…'}
                    />
                </label>
            )}

            <label className="mt-2 flex min-h-[28px] items-center gap-2 text-ui-xs text-zinc-300">
                <input
                    type="checkbox"
                    checked={draft.allowWrites}
                    onChange={e => set({ allowWrites: e.target.checked })}
                />
                Allow write operations (blocked in Plan Mode)
            </label>

            <div className="mt-3 flex flex-wrap items-center gap-2">
                <button type="button" className={PRIMARY} disabled={busy} onClick={onSave}>
                    {draft.id ? 'Save changes' : 'Add server'}
                </button>
                <button type="button" className={QUIET} disabled={busy} onClick={onCancel}>
                    Cancel
                </button>
                <span className="text-ui-2xs text-zinc-600">Secrets are encrypted at rest; backups redact them.</span>
            </div>
        </div>
    );
};

export default McpServerForm;
