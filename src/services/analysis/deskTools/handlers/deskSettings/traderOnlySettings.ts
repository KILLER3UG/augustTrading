/**
 * What `desk_settings_write` must leave to the trader. These are the same rules `settings_update` follows
 * (`agentSettingsCatalog.ts`): a limit on real trades goes on a card, and keys, addresses and new MCP servers
 * are changed by hand in Settings.
 */
import { RISK_TARGETS } from '../../../../trade/riskChangeProposal';

/** `risk_percent`, `riskPercent` and `RiskPercent` are the same key to the tool. */
const plain = (key: string): string => key.replace(/_/g, '').toLowerCase();

const REAL_TRADE_LIMITS = new Set(RISK_TARGETS.map(plain));
const PROVIDER_SECRETS = new Set(['apikey', 'baseurl']);
const ADDS_OR_REMOVES = new Set(['add', 'remove', 'delete']);

/** Null when the agent may make this change itself. */
export const whyTraderOnly = (section: string, action: string, patch: Record<string, unknown>): string | null => {
    const keys = Object.keys(patch);
    if (section === 'risk') {
        const limits = keys.filter(key => REAL_TRADE_LIMITS.has(plain(key)));
        return limits.length === 0 ? null
            : `${limits.join(', ')} guards real trades, so the trader confirms it. Propose it with settings_update (limits.*)`;
    }
    if (section === 'providers' && (ADDS_OR_REMOVES.has(action) || keys.some(key => PROVIDER_SECRETS.has(plain(key))))) {
        return 'only the trader adds or removes an AI provider or changes its key or address, in Settings';
    }
    if (section === 'mcp' && (ADDS_OR_REMOVES.has(action) || action === 'update')) {
        return 'only the trader adds, edits or removes an MCP server, in Settings. You may toggle or refresh a saved one';
    }
    return null;
};
