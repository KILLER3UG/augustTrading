'use strict';
/** The main screen: the sidebar, the chart, the screener and what was removed. */

const fs = require('fs');
const path = require('path');
const { ok, ROOT, installStorage, readSource, readDeskSources, readDeskModule, loadModule } = require('./kit.cjs');

// The sidebar is one list without tabs, and no two entries open the same screen.
const checkSidebar = () => {
    const read = readSource;
    const app = read('src/App.tsx') + read('src/components/shell/app/NavigationColumn.tsx');
    const dockPanel = read('src/components/trade/TradeChatPanel.tsx') + read('src/components/trade/chatPanel/ChatPanelHeader.tsx');

    // A bar of icons for the screens and a column for the chats. The chart has four tools at rest and four level lines,
    // the side of a trade comes from the ledger, and Chat starts with its column closed.
    ok('chart: the rail carries interactive drawing tools, position boxes, magnet, undo/redo, and Clear AI Drawings',
        (() => {
            const tools = read('src/services/trade/chartDeckCore.ts');
            const rail = read('src/components/trade/ChartToolRail.tsx');
            const flyout = read('src/components/trade/rail/RailFlyout.tsx');
            return ['Trendline', 'Long Position', 'Short Position', 'Freehand — drag to draw', 'Eraser — click a shape'].every(name => tools.includes(name))
                && /findCategoryForTool/.test(rail) && /grp\.tools\.map/.test(flyout)
                && /<Magnet\b/.test(rail)
                && /Undo last drawing/.test(read('src/components/trade/chart/ChartToolPill.tsx'))
                && /Clear AI Drawings/.test(flyout)
                && (rail.match(/<RailButton\b/g) || []).length >= 8;
        })(),
        'the tool rail must offer interactive shape tools, Long/Short position boxes, magnet, undo/redo, and Clear AI Drawings');
    ok('chart: a verdict draws at most four level lines',
        /\.slice\(0, 2\)/.test(read('src/services/trade/chartData.ts')),
        'five labelled lines turned the tape into a ladder');
    ok('sidebar: the Long/Short tag comes from the ledger, not from prose',
        /signalRowById/.test(read('src/components/shell/ConversationGroups.tsx'))
            && /conversationSide/.test(read('src/components/shell/ConversationGroups.tsx')),
        'a guessed side is a fabricated claim');
    ok('chat: the conversation column mounts open with the rail, and the sidebar owns the ONE hide',
        !/agentsColumnOpen/.test(app) && !/onToggleColumn=/.test(app)
            && !/onToggleColumn\?: \(\) => void/.test(read('src/components/shell/ShellRail.tsx'))
            && !/conversation-hide/.test(read('src/components/shell/ConversationGroups.tsx'))
            && !/PanelLeftClose/.test(read('src/components/shell/ConversationGroups.tsx'))
            && /<SidebarToggle expanded /.test(read('src/components/shell/ShellRail.tsx')),
        'the old Chats clock is gone; hiding is the rail header\'s one control, not a second icon by RECENT');
    ok('shell: the layout pill heads the one sidebar column (the icon strip is gone)',
        /data-testid="layout-pill"/.test(read('src/components/shell/LayoutSwitch.tsx'))
            && /<LayoutPill/.test(read('src/components/shell/ShellRail.tsx'))
            && !/shell-surface-rail/.test(read('src/components/shell/ShellRail.tsx'))
            && !/shell-column-toggle/.test(read('src/components/shell/ShellRail.tsx'))
            && /shell-rail-resize/.test(read('src/components/shell/ShellRail.tsx')),
        'ruling 1.2: the pill IS the surface switch; a second strip would be a second switch');
    ok('shell: the column has no Search row and no mode switch (the rail owns both)',
        !/shell-search/.test(read('src/components/shell/ShellRail.tsx'))
            && !/<ShellModeSwitch/.test(read('src/components/shell/ShellRail.tsx')),
        'a Search row in the list duplicates the search the Agents column owns');
    // The New chat row says "Ctrl K". The shortcut is in the command bar, which calls App's `startDeskChat`.
    ok('shell: Ctrl/Cmd+K starts a new chat, as its row promises',
        /startDeskChatRef\.current = \(\) => startDeskChat\(\);/.test(read('src/components/shell/app/useDesk.ts'))
            && /keydown/.test(read('src/hooks/useCommandBar.ts'))
            && /e\.key !== 'k'/.test(read('src/hooks/useCommandBar.ts'))
            && /case 'new-chat':\s*startDeskChatRef\.current\(\);/.test(read('src/hooks/useCommandBar.ts')),
        'a printed chord with no handler is the dead-control class');
    ok('the dock carries no conversation tabs',
        !/role="tablist"/.test(dockPanel) && !/rail-tab-/.test(dockPanel),
        'a segmented control hides half the column at rest; the reference is one scroll');
    ok('one conversation list component, rendered by the shell column',
        (read('src/components/shell/ConversationGroups.tsx').match(/data-testid="conversation-row"/g) || []).length === 1
            && /<ConversationGroups/.test(read('src/components/shell/ShellRail.tsx')),
        'two row implementations is how the two lists drift apart');
    // The [Desk | Chat] switch chooses the screen, and Settings opens from the account row. The four record screens are
    // parts of Settings, and each use of LearnView names its tab.
    ok('the rail is two desk modes (the pill) + Settings (the account row), and LearnView is pinned per use',
        /layout-pill-desk/.test(read('src/components/shell/LayoutSwitch.tsx'))
            && /layout-pill-chat/.test(read('src/components/shell/LayoutSwitch.tsx'))
            && /surface-switch-settings/.test(read('src/components/shell/shellChrome.tsx'))
            && !/surface-switch-skills/.test(read('src/components/shell/ShellRail.tsx'))
            && !/surface-switch-memory/.test(read('src/components/shell/ShellRail.tsx'))
            && /tab="skills"/.test(read('src/components/settings/settingsSectionRenderer.tsx'))
            && /tab: LearnTab;/.test(read('src/components/learn/LearnView.tsx'))
            && /data-testid="memory-tab"/.test(read('src/components/settings/tabs/MemoryTab.tsx')),
        'the record surfaces are modal sections; LearnView still names its tab');
};

// What was taken off the main screen must still be reachable elsewhere.
const checkMainScreen = () => {
    const read = readSource;
    const sessionChip = read('src/components/shared/SessionChip.tsx');
    const trade = read('src/components/trade/workspace/TickerBar.tsx') + read('src/components/trade/workspace/ChartFooter.tsx')
        + read('src/components/trade/TradeView.tsx');
    const composer = read('src/components/trade/panels/ChatComposer.tsx') + read('src/components/trade/composer/AttachMenu.tsx');
    const chart = read('src/components/trade/TradingChart.tsx')
        + read('src/components/trade/chart/hooks/useChartInstance.ts');
    const chrome = read('src/components/shell/shellChrome.tsx');
    const app = read('src/components/shell/app/NavigationColumn.tsx') + read('src/components/shell/app/AppWindows.tsx');

    // There is no bar on top: the dock names the chat, and the bias row shows the session.
    ok('session chip: names the region, no brand mark and no status cluster',
        !fs.existsSync(path.join(ROOT, 'src/components/shared/Header.tsx'))
            && !fs.existsSync(path.join(ROOT, 'src/components/shell/StatusCluster.tsx'))
            && /data-testid="session-chip"/.test(sessionChip)
            && /SESSION_CHIP_LABEL\[sessionContext\.currentSession\]/.test(sessionChip)
            && !/Live<\/span>/.test(sessionChip)
            && /SessionChip/.test(read('src/components/trade/chatPanel/MarketReadRow.tsx')),
        'the mock bar has one live dot; the pill says WHICH session is live — a generic Live answers nothing');
    ok('a FAILED save still speaks — the account row now, the bar is gone',
        /data-testid="header-save-failed"/.test(chrome),
        'silence is only fine while the write is healthy');
    ok('activity: the drawer keeps a door — the account row, not the bar',
        /nav-activity/.test(chrome) && /onOpenActivity=\{\(\) => setIsJobsDrawerVisible\(true\)\}/.test(app)
            && /jobs=\{\{ open: isJobsDrawerVisible/.test(app)
            && /<JobsDrawer \{\.\.\.jobs\} \/>/.test(read('src/components/shell/AppOverlays.tsx')),
        'removing the pill without a new opener orphans the drawer');
    ok('chart head: no tool buttons and no metrics band',
        !/screener-trigger/.test(trade.slice(0, trade.indexOf('<SymbolPicker')))
            && !/trade-pinned-trigger/.test(trade.slice(0, trade.indexOf('<SymbolPicker')))
            && /onOpenScreener=/.test(trade)
            && /onOpenWatchList=\{onOpenWatchList\}/.test(trade),
        'the tools live in the symbol picker, not on the chart head');
    ok('chart head: ONE book control — the drawer strip, not a second head toggle',
        !/trade-book-toggle/.test(trade) && /orderbook-drawer-strip/.test(trade),
        'two controls for one action is the chrome the mock deletes');
    ok('chart: the 24h fields are a crosshair readout, not a resting row',
        /overPlot && \(/.test(chart) && /subscribeCrosshairMove/.test(chart)
            && /unsubscribeCrosshairMove/.test(chart),
        'a readout that never leaves is the band coming back');
    ok('composer: the box is + / model / send, and the full-analysis action lives in its menu',
        !/Scan → skills/.test(composer)
            && /data-testid="composer-full-analysis"/.test(composer)
            && composer.indexOf('composer-full-analysis') > composer.indexOf('attach-menu'),
        'the remaining action has no door in the composer menu');
};

// Lessons need no approval any more, and nothing of that screen is left.
const checkApprovalsGone = () => {
    const read = readSource;

    const learn = read('src/components/learn/LearnView.tsx');
    ok('approvals: the Learning surface has no coach tab and no approvals branch',
        !/id: 'coach'/.test(learn) && !/tab === 'coach'/.test(learn) && !/AmendmentsInbox/.test(learn));
    ok('approvals: the corrections log — and its one Undo — moved to Settings → Memory',
        /AmendmentsInbox/.test(read('src/components/settings/tabs/MemoryTab.tsx'))
        && /undoAmendment/.test(read('src/components/learn/AmendmentsInbox.tsx')));
    ok('approvals: the dead components are DELETED, not orphaned',
        !fs.existsSync(path.join(ROOT, 'src/components/learn/ActionApprovals.tsx'))
        && !fs.existsSync(path.join(ROOT, 'src/components/chat/CoachThreadPanel.tsx'))
        && !fs.existsSync(path.join(ROOT, 'src/utils/approvalInbox.ts'))
        && /autoJournalPolicyFor/.test(read('src/utils/autoJournalRules.ts')));
    ok('approvals: the rail row and both coach hops are removed, not orphaned',
        !/shell-approvals/.test(read('src/components/shell/ShellRail.tsx'))
        && !/onOpenCoach/.test(read('src/components/trade/TradeView.tsx'))
        && !/onOpenCoach/.test(read('src/components/shell/app/MainPage.tsx')));
    ok('amend_memory: the tool writes DIRECTLY (applyAmendmentNow) — no approval gate to remove',
        /applyAmendmentNow/.test(readDeskSources())
        && /no human approval gate on memory writes/.test(read('src/services/learning/memoryAmendments.ts')));
};

// "Best setups" and the screener must name the same best coin. Both tools are offered in the first round, and a switch
// of coin is written in one place.
const checkMarketDiscovery = () => {
    const bs = loadModule('src/services/trade/bestSetups.ts');
    const row = (over = {}) => ({
        symbol: 'ETHUSDT', baseAsset: 'ETH', price: 3000, change24h: 2,
        quoteVolume: 1e9, rsi14: 55, regime: 'up', edge: '7W/5L',
        setups: [
            { title: 'Range breakout', side: 'long', barsAgo: 0 },
            { title: 'Trend pullback', side: 'long', barsAgo: 1 },
        ],
        ...over,
    });

    const full = bs.bestSetupScore(row());
    // Two long setups (+6), a regime that agrees (+3), a trigger on this candle (+2), a calm RSI (+1) and the trader's
    // 7 wins and 5 losses (+1) give 13.
    ok('best setups: every point is a measured, printed term',
        full.direction === 'long' && full.score === 13 && full.reasons.length >= 5
        && full.reasons.some(r => r.includes('+6'))
        && full.reasons.some(r => r.includes('+3'))
        && full.reasons.some(r => r.includes('+2')),
        JSON.stringify(full));
    ok('best setups: a "watch" detector is NOT a trade candidate',
        bs.bestSetupScore(row({ setups: [{ title: 'Inside bar', side: 'watch' }] })).direction === null);
    ok('best setups: an opposing regime costs, and a missing RSI costs nothing',
        bs.bestSetupScore(row({
            regime: 'down', rsi14: null, edge: '',
            setups: [{ title: 'Range breakout', side: 'long', barsAgo: 3 }],
        })).score === 1);
    const mixed = bs.bestSetupScore(row({
        regime: 'range', edge: '', rsi14: 50,
        setups: [{ title: 'Breakout', side: 'long' }, { title: 'Failed break', side: 'short' }],
    }));
    ok('best setups: live long AND short setups are penalised, not double counted',
        mixed.score === 2 && mixed.reasons.some(r => /both long and short/.test(r)),
        JSON.stringify(mixed));
    const tied = bs.rankBestSetups([
        row({ symbol: 'AAAUSDT', quoteVolume: 1e6 }),
        row({ symbol: 'BBBUSDT', quoteVolume: 2e6 }),
    ], { minScore: 0 });
    ok('best setups: equal scores break by liquidity, so two runs print one order',
        tied.ranked.length === 2 && tied.ranked[0].symbol === 'BBBUSDT'
        && tied.withSetups === 2 && tied.eligible === 2);
    const quiet = bs.rankBestSetups([row()], { minScore: 30 });
    ok('best setups: a quiet market refuses to promote the least-bad row',
        quiet.ranked.length === 0 && quiet.withSetups === 1 && quiet.eligible === 0
        && /NO BEST SETUP CLEARED THE BAR/.test(bs.bestSetupsToMarkdown(quiet, { top: 60, interval: '15m', minScore: 30 })));
    ok('best setups: the digest prints the formula and the chart-switch next step',
        /switch_chart_symbol/.test(bs.bestSetupsToMarkdown(tied, { top: 60, interval: '15m', minScore: 0 }))
        && /NOT a probability/.test(bs.bestSetupsToMarkdown(tied, { top: 60, interval: '15m', minScore: 0 })));

    const desk = loadModule('src/services/analysis/DeskToolsService.ts');
    const names = desk.DESK_TOOL_DEFINITIONS.map(d => d.function.name);
    ok('discovery: both tools have real schemas on the wire',
        names.includes('find_best_setups') && names.includes('switch_chart_symbol'));
    ok('discovery: both are on the FIRST round, not one load_tools call away',
        desk.INITIAL_DESK_TOOL_NAMES.includes('find_best_setups')
        && desk.INITIAL_DESK_TOOL_NAMES.includes('switch_chart_symbol'));
    ok('discovery: a chart switch is a write and must never replay from cache',
        desk.isRepeatGatedTool('switch_chart_symbol') === false
        && desk.isRepeatGatedTool('find_best_setups') === true);
    ok('discovery: the transcript prints words, never tool identifiers',
        desk.toolLabel('find_best_setups') === 'best setups'
        && desk.toolLabel('switch_chart_symbol') === 'chart switch');
    ok('discovery: the mandate names the workflow only on seats that can run it',
        desk.deskToolsMandateFor(['find_best_setups', 'switch_chart_symbol']).includes('MARKET DISCOVERY')
        && !desk.deskToolsMandateFor(['get_market_packet']).includes('MARKET DISCOVERY'));
    ok('discovery: the tool description carries the ONE score formula',
        desk.DESK_TOOL_DEFINITIONS.find(d => d.function.name === 'find_best_setups')
            .function.description.includes(bs.SCORE_FORMULA));

    const tk = loadModule('src/utils/toolKinds.ts');
    ok('discovery: the vocabulary names both tools and their kinds in the same change',
        tk.DESK_TOOL_NAMES.includes('find_best_setups')
        && tk.DESK_TOOL_NAMES.includes('switch_chart_symbol')
        && tk.toolKindOf('best setups').kind === 'compute'
        && tk.toolKindOf('chart switch').kind === 'draw');

    // The write itself: it must reach the row that all screens read, and doing it again changes nothing. The chat store
    // saves through `window`.
    installStorage();
    // The timer does nothing: a late save would run when this window is gone, and print a false error.
    globalThis.window = {
        setTimeout: () => 0, clearTimeout() {}, addEventListener() {}, removeEventListener() {},
        localStorage: globalThis.localStorage,
    };
    const store = loadModule('src/services/trade/chatStore.ts');
    store.setActiveSymbol('ETHUSDT');
    ok('chart switch: the one writer moves the ACTIVE session row',
        store.getActiveSession()?.symbol === 'ETHUSDT');
    ok('chart switch: switching to the same coin reports the current symbol',
        store.setActiveSymbol('ETHUSDT') === 'ETHUSDT'
        && store.setActiveSymbol('SOLUSDT') === 'ETHUSDT'
        && store.getActiveSession()?.symbol === 'SOLUSDT');

    const read = readSource;
    const picker = read('src/components/trade/SymbolPicker.tsx');
    const trade = read('src/components/trade/TradeView.tsx');
    const rail = read('src/components/shell/ShellRail.tsx');
    // The trader and the desk's tools each have a way to the screener.
    ok('screener: the picker opens the panel, and the desk tools stay',
        /screener-trigger/.test(picker)
            && /<ScreenerPanel /.test(trade)
            && /market-watch-toggle/.test(read('src/components/trade/MarketWatchButton.tsx'))
            && /run_screener|find_best_setups/.test(readDeskSources()));
    const toggle = read('src/components/shell/SidebarToggle.tsx');
    const outlet = read('src/components/shell/SurfaceOutlet.tsx');
    ok('shell: ONE collapse control per state — the rail\'s pill row when open, the header bar when away',
        /shell-rail-collapse/.test(toggle) && /nav-rail-toggle-header/.test(toggle)
        && /aria-keyshortcuts/.test(toggle) && /aria-pressed=\{expanded\}/.test(toggle)
        && /aria-label="Toggle sidebar"/.test(toggle)
        // The open sidebar has its own button to close it. The button to open it shows only while it is closed.
        && /<SidebarToggle expanded /.test(read('src/components/shell/ShellRail.tsx'))
        && /<SidebarToggle expanded=\{false\}/.test(outlet)
        && /collapsed-rail-bar/.test(outlet)
        && !fs.existsSync(path.join(ROOT, 'src/components/shared/Header.tsx'))
        && /Hide conversation · Ctrl\+B/.test(toggle)
        && /Show conversation · Ctrl\+B/.test(toggle),
        'a collapsed rail is 0px: its control cannot live inside it');
    ok('conversations: the hide control lives in the sidebar, not the icon rail',
        !/onToggleColumn/.test(rail)
        && !/shell-column-toggle/.test(rail)
        && !/onHideConversation/.test(rail)
        && !/onHideConversation/.test(read('src/components/shell/ConversationGroups.tsx'))
        && /<SidebarToggle expanded onToggle=\{onCollapse\}/.test(rail),
        'the clock icon was a second toggle for a column the sidebar already hides');
    ok('new chat: the ⌘K keycap is gone, the Ctrl/Cmd+K chord still works',
        !/<kbd/.test(read('src/components/shell/ConversationGroups.tsx'))
        && /New chat · Ctrl\+K/.test(read('src/components/shell/ConversationGroups.tsx'))
        && /keydown/.test(read('src/hooks/useCommandBar.ts')));
    ok('chart switch: the picker and the desk tool use the ONE session writer',
        /chatStore\.setActiveSymbol\(next\)/.test(trade)
        && /export const setActiveSymbol/.test(read('src/services/trade/liveChats/activeChat.ts'))
        && /setActiveSymbol\(next\)/.test(readDeskSources()));
};

// No reading may look better than it is: data from another exchange says so, volatility is measured, old rows are
// settled first, and the prompt list matches its ids.
const checkHonestReadings = () => {
    const read = readSource;
    const ks = loadModule('src/services/analysis/KlineService.ts');
    ok('kline source: the native and unavailable reads carry NO spot-mirror note',
        ks.spotMirrorSourceNote('futures') === null && ks.spotMirrorSourceNote('unavailable') === null);
    ok('kline source: the degraded read IS named, and names the perp mark',
        (() => {
            const note = ks.spotMirrorSourceNote('spot-mirror');
            return typeof note === 'string' && note.includes('SPOT MIRROR') && note.includes('perp mark');
        })());
    ok('candle-aligned TTL: a mid-5m read never pins a bar past its close (floor 5s, cap 300s)',
        (() => {
            const t0 = 1730000000000; // arbitrary wall clock
            for (let i = 0; i < 300; i++) {
                const ttl = ks.candleAlignedTtlMs('5m', t0 + i * 1000);
                if (ttl < 5000 || ttl > 300000) return false;
            }
            return ks.candleAlignedTtlMs('1d', t0) === 30000; // unknown/slow interval keeps the flat bound
        })());

    const desk = loadModule('src/services/analysis/DeskToolsService.ts');
    ok('desk cache: the kline-backed stamped tools ride the SAME candle-aligned rule',
        desk.klineBackedCacheTtlMs(1730000000000) === ks.candleAlignedTtlMs('5m', 1730000000000));

    const order = loadModule('src/services/signals/signalOrder.ts');
    const rows = [
        { status: 'open', signal: { emittedAt: 300 } },
        { status: 'resolved', signal: { emittedAt: 100 } },
        { status: 'open', signal: { emittedAt: 500 } },
        { status: 'open', signal: { emittedAt: 200 } },
    ];
    ok('settlement queue: the oldest OPEN row is first and a resolved row never queues',
        JSON.stringify(order.openSignalsOldestFirst(rows).map(r => r.signal.emittedAt))
        === JSON.stringify([200, 300, 500]));
    ok('settlement queue: an empty open set queues nothing (never reads as "no signals")',
        order.openSignalsOldestFirst([]).length === 0);

    const ids = loadModule('src/constants/promptIds.ts').PROMPT_REGISTRY_IDS;
    const registryIds = [...read('src/constants/promptRegistry.ts').matchAll(/\n\s+id: '([^']+)'/g)].map(m => m[1]);
    ok('prompt registry: every registered id is in the bare-ids list (overrides cannot silently stop counting)',
        registryIds.length > 0 && registryIds.every(id => ids.includes(id)),
        `registry=${registryIds.length} ids=${ids.length}`);
    ok('prompt registry: the bare-ids list carries no orphan the registry does not register',
        ids.every(id => registryIds.includes(id)));
    ok('prompt registry: no duplicate id in either list',
        new Set(registryIds).size === registryIds.length && new Set(ids).size === ids.length);

    // It must say where the volatility comes from.
    const mc = read('src/services/analysis/monteCarlo/monteCarloReport.ts');
    ok('monte carlo: the receipt names a MEASURED volatility as measured from the tape',
        mc.includes("'measured from the tape (ATR14)'") && mc.includes("'supplied by the caller'"));
    ok('monte carlo: the tool schema no longer advertises a 2×stop default',
        !readDeskSources().includes('Default: 2× the entry→stop distance'));
    // Without an ATR the tool refuses. It never guesses the volatility from the stop distance.
    ok('monte carlo: the pipeline refuses rather than assume volatility from the stop distance',
        readDeskModule('handlers/simulationHandlers.ts').includes('ATR14 could not be measured from the tape')
        && !readDeskSources().includes('slDistance * 2'));

    // A row with weaker data is marked, and the summary says what the mark means. The source is read, because the
    // module loads all of the market data code.
    const sc = read('src/services/trade/screener.ts');
    ok('screener: a degraded row carries the flag, a mark, and a named-source line',
        sc.includes('degraded: boolean')
        && sc.includes("r.degraded ? '*' : ''")
        && sc.includes('spotMirrorSourceNote'));
    ok('screener: the spot-mirror marker rides the digest and the panel',
        sc.includes("'*'") && /degraded/.test(read('src/components/trade/ScreenerPanel.tsx')));
    ok('the third ingestion path is gated: MarketDataService parses through candleShape',
        read('src/services/analysis/marketData/candles.ts').includes('coerceCandles')
        && read('src/utils/candleShape.ts').includes('export const coerceCandles'));
    ok('the chat surface offers the skill_view its own prompts instruct',
        (() => {
            const surface = read('src/services/trade/chatSurface/surfaceTools.ts');
            const tools = (surface.match(/export const CHAT_SURFACE_TOOLS = \[([\s\S]*?)\];/) || [])[1] || '';
            return /'skill_view'/.test(tools);
        })());
};

module.exports = [checkSidebar, checkMainScreen, checkApprovalsGone, checkMarketDiscovery, checkHonestReadings];
