// TAB: Analysis — hybrid mode, stillness and the advanced capture
// switches (SettingsMenu "TAB 2").
//
// Moved verbatim from the inline body. `deskToolsEnabled`, `idleMotionEnabled`
// and `isAdvancedOpen` are the parent's state, passed under their local names —
// they must stay in SettingsMenu so a choice survives leaving and re-entering
// the tab. The service setter `setIdleMotionEnabled` is imported here because
// only this body writes through it.
import React, { useState, useSyncExternalStore } from 'react';
import { Activity, ChevronDown, ClipboardCheck, Layers, Server, Target, Wrench } from '../../shared/Icons';
import { ToggleSwitch } from '../../shared/ToggleSwitch';
import { HarnessControls } from '../SessionUsagePanel';
import { SettingsGroup, SettingsPageHeader, SettingsRow } from './shared';
import Disclosure from '../../shared/Disclosure';
import DeskToolCatalogue from './DeskToolCatalogue';
import PaperDeskCard from '../PaperDeskCard';
import AlertsCard from '../AlertsCard';
import { McpServersCard } from '../McpServersCard';
import { setIdleMotionEnabled } from '../../../services/desk/idleMotion';
import { getHarnessSettings, saveHarnessSettings, subscribeHarnessSettings } from '../../../utils/harnessSettings';
import {
    MARKET_VENUE_OPTIONS,
    getSelectedMarketVenue,
    setSelectedMarketVenue,
    type MarketVenue,
} from '../../../services/market/ExchangeAdapterService';
import { askDesk } from '../../../utils/askDesk';
import type { SettingsTabProps } from './types';

import { Button } from '../../ui/Button';
export interface GeneralTabProps extends SettingsTabProps {
    // Hybrid & Capturing
    isHybridIntelligenceEnabled: boolean;
    onToggleHybridIntelligence?: () => void;
    setIsHybridIntelligenceEnabled?: (enabled: boolean) => void;
    isAutoCapturing?: boolean;
    onToggleAutoCapturing?: () => void;
    isEntryNotHitCapturing?: boolean;
    onToggleEntryNotHitCapturing?: () => void;
    // Parent-local state, passed down (see header comment).
    deskToolsEnabled: boolean;
    setDeskToolsEnabled: React.Dispatch<React.SetStateAction<boolean>>;
    idleMotionEnabled: boolean;
    isAdvancedOpen: boolean;
    setIsAdvancedOpen: React.Dispatch<React.SetStateAction<boolean>>;
}

const GeneralTab: React.FC<{ tab: GeneralTabProps }> = ({ tab: props }) => {
    const harness = useSyncExternalStore(subscribeHarnessSettings, getHarnessSettings, getHarnessSettings);
    const [venue, setVenue] = useState<MarketVenue>(() => getSelectedMarketVenue());
    const {
        isHybridIntelligenceEnabled,
        deskToolsEnabled,
        idleMotionEnabled,
        isAdvancedOpen,
        setIsAdvancedOpen,
        isAutoCapturing,
        onToggleAutoCapturing,
        isEntryNotHitCapturing,
        onToggleEntryNotHitCapturing,
    } = props;

    return (
        <div className="space-y-5 animate-fade-in">
            <SettingsPageHeader
                title="Analysis"
                description="How the harness thinks, what it is allowed to call, and how still the indicators sit."
            />

            <SettingsGroup title="Analysis modes">
                <SettingsRow
                    icon={<Activity className="h-4 w-4" aria-hidden="true" />}
                    title="Hybrid Intelligence"
                    description="Adds real-time market data (price, RSI, MACD, EMAs) so the models reason over live context. A change is proposed in chat and applied on the trader's card."
                    control={
                        <div className="flex shrink-0 items-center gap-2">
                            <span
                                className="rounded-control border border-hairline bg-surface-panel/60 px-2 py-1 font-mono text-ui-xs uppercase tracking-wider text-zinc-300"
                                data-testid="setting-status-hybridIntelligence"
                            >
                                {isHybridIntelligenceEnabled ? 'ON' : 'OFF'}
                            </span>
                            <Button variant="secondary"
                                type="button"
                                onClick={() => askDesk('setting', { target: 'hybridIntelligence', label: 'Hybrid Intelligence', next: !isHybridIntelligenceEnabled })}
                                data-testid="setting-ask-hybridIntelligence"
                            >
                                Change in chat
                            </Button>
                        </div>
                    }
                />
            </SettingsGroup>

            <SettingsGroup title="Analyst desk">
                <SettingsRow
                    icon={<Wrench className="h-4 w-4" aria-hidden="true" />}
                    title="Desk Tools"
                    description="Lets the desk call live tools anytime — web search, funding/OI, order book, liquidations, BTC context, session timing. A change is proposed in chat and applied on the trader's card."
                    control={
                        <div className="flex shrink-0 items-center gap-2">
                            <span
                                className="rounded-control border border-hairline bg-surface-panel/60 px-2 py-1 font-mono text-ui-xs uppercase tracking-wider text-zinc-300"
                                data-testid="setting-status-deskToolsEnabled"
                            >
                                {deskToolsEnabled ? 'ON' : 'OFF'}
                            </span>
                            <Button variant="secondary"
                                type="button"
                                onClick={() => askDesk('setting', { target: 'deskToolsEnabled', label: 'Desk Tools', next: !deskToolsEnabled })}
                                data-testid="setting-ask-deskToolsEnabled"
                            >
                                Change in chat
                            </Button>
                        </div>
                    }
                />
                <SettingsRow
                    icon={<Target className="h-4 w-4" aria-hidden="true" />}
                    title="Quant engine (verify tool)"
                    description="Lets the desk check a setup against the K2-CSMF quant signal (alpha_symbol_signal, alpha_market_scan) from a connected Agentic-Trading MCP server. It verifies; it never gates or places a trade. Off by default: its tested edge is weak."
                    control={
                        <ToggleSwitch
                            checked={harness.quantEngineEnabled}
                            onChange={() => saveHarnessSettings({ quantEngineEnabled: !harness.quantEngineEnabled })}
                            label="Toggle quant engine verify tool"
                            testId="settings-quant-engine"
                        />
                    }
                />
                {/* Read-only paper desk status: only while the quant engine is on and a
                    status file exists (the card itself returns null otherwise). */}
                {harness.quantEngineEnabled && <PaperDeskCard enabled={harness.quantEngineEnabled} framed={false} />}
                <SettingsRow
                    icon={<Server className="h-4 w-4" aria-hidden="true" />}
                    title="Market data venue"
                    description="Which public tape the analysis reads. Public unauthenticated feeds only — no keys, no account. Binance stays the default because the deep orderflow and long/short metrics are Binance-only."
                    control={
                        <select
                            data-testid="market-venue-select"
                            aria-label="Market data venue"
                            value={venue}
                            onChange={event => {
                                const next = event.target.value as MarketVenue;
                                setVenue(next);
                                setSelectedMarketVenue(next);
                            }}
                            className="h-8 shrink-0 rounded-control border border-hairline bg-surface-panel/60 px-2 font-mono text-ui-xs tabular-nums text-zinc-200 transition-colors hover:bg-zinc-800"
                        >
                            {MARKET_VENUE_OPTIONS.map(option => (
                                <option key={option.value} value={option.value}>{option.label}</option>
                            ))}
                        </select>
                    }
                />
                <SettingsRow
                    icon={<Activity className="h-4 w-4" aria-hidden="true" />}
                    title="Reduce motion"
                    description="Stills the indicators that never stop — the running-turn edge, the live-feed ring, the working dot. On means the screen stays steady."
                    control={
                        <ToggleSwitch
                            checked={!idleMotionEnabled}
                            onChange={() => setIdleMotionEnabled(!idleMotionEnabled)}
                            label="Toggle reduced motion"
                        />
                    }
                />
            </SettingsGroup>

            <AlertsCard />

            <SettingsGroup title="Composer & transcript" description="How running turns handle queued follow-ups and finished tool receipts.">
                <SettingsRow
                    icon={<Activity className="h-4 w-4" aria-hidden="true" />}
                    title="Send while running"
                    description="Default action when you press Enter during an active turn (Alt+Enter uses the other mode)."
                    control={
                        <div
                            data-testid="settings-send-while-running"
                            role="group"
                            aria-label="Send while running"
                            className="inline-flex shrink-0 rounded-control border border-hairline bg-surface-panel/80 p-0.5"
                        >
                            {(['steer', 'queue'] as const).map(mode => {
                                const active = harness.sendWhileRunning === mode;
                                return (
                                    <button
                                        key={mode}
                                        type="button"
                                        data-testid={`settings-send-${mode}`}
                                        aria-pressed={active}
                                        onClick={() => saveHarnessSettings({ sendWhileRunning: mode })}
                                        className={`rounded-control px-2.5 py-1 text-ui-xs font-medium capitalize transition-colors ${
                                            active
                                                ? 'bg-zinc-800 text-zinc-100'
                                                : 'text-zinc-500 hover:text-zinc-300'
                                        }`}
                                    >
                                        {mode}
                                    </button>
                                );
                            })}
                        </div>
                    }
                />
                <SettingsRow
                    icon={<Layers className="h-4 w-4" aria-hidden="true" />}
                    title="Auto-fold tool work"
                    description="Collapse completed multi-tool runs into a single expandable summary row."
                    control={
                        <ToggleSwitch
                            checked={harness.autoFoldTools}
                            onChange={() => saveHarnessSettings({ autoFoldTools: !harness.autoFoldTools })}
                            label="Toggle auto-fold tool work"
                            testId="settings-auto-fold-tools"
                        />
                    }
                />
            </SettingsGroup>

            {/* What the switch above turns ON. Six of the forty tools were
                named; the rest were not, and the ones nobody names are
                exactly the ones that write. */}
            <DeskToolCatalogue />

            <McpServersCard />

            {/* ADVANCED — fine-tuning; most users never touch these. */}
            {/* The shared disclosure, like every other expander in the app: one
                mechanism, one keyboard behaviour, one look. */}
            <Disclosure
                testId="settings-advanced"
                label="Advanced"
                open={isAdvancedOpen}
                onToggle={setIsAdvancedOpen}
                summary={(
                    <span className="flex items-center justify-between gap-4">
                        <span className="min-w-0">
                            <span className="block text-ui-caption font-semibold text-zinc-200">Advanced</span>
                            <span className="mt-0.5 block text-ui-dense text-zinc-500">Context injection and capture prompts — most users can leave these as-is.</span>
                        </span>
                        <ChevronDown className={`h-4 w-4 shrink-0 text-zinc-500 transition-transform duration-150 ease-[var(--ease-snappy)] ${isAdvancedOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
                    </span>
                )}
                summaryClassName="flex w-full items-center justify-between gap-4 rounded-bubble border border-hairline bg-surface-panel/50 px-4 py-3 text-left transition-colors hover:bg-zinc-800/40"
                bodyClassName="mt-3 space-y-3 animate-fade-in"
            >

                        {/* The harness's model-behavior dials — effort, the session
                            guard, the edge floor, default leverage, settlement —
                            moved here from the Data tab (stage 3): they are analysis
                            behavior. The cost cap that used to be in this list went
                            with the debate engine. */}
                        <SettingsGroup title="Harness dials" description="Model effort, the session guard, the edge floor, the default leverage and the trader's Risk Constitution.">
                            <HarnessControls />
                        </SettingsGroup>

                        {onToggleAutoCapturing && (
                            <SettingsGroup title="Automated capture prompts" description="When to ask for trade results automatically. All default: off.">
                                <SettingsRow
                                    icon={<ClipboardCheck className="h-4 w-4" aria-hidden="true" />}
                                    title="Post-trade result capture"
                                    description={isAutoCapturing
                                        ? 'On — when the autopilot confirms a WIN/LOSS, the full capture modal opens so dollars and discipline tags reach the journal.'
                                        : 'Off — an autopilot-confirmed outcome logs immediately (percent-only PnL).'}
                                    control={<ToggleSwitch checked={!!isAutoCapturing} onChange={onToggleAutoCapturing} label="Toggle post-trade result capture" />}
                                />
                                {onToggleEntryNotHitCapturing && (
                                    <SettingsRow
                                        icon={<Target className="h-4 w-4" aria-hidden="true" />}
                                        title="Entry not hit"
                                        description="Ask what happened when price never reached the entry."
                                        control={<ToggleSwitch checked={!!isEntryNotHitCapturing} onChange={onToggleEntryNotHitCapturing} label="Toggle entry not hit capture" />}
                                    />
                                )}
                            </SettingsGroup>
                        )}
            </Disclosure>
        </div>
    );
};

export default GeneralTab;
