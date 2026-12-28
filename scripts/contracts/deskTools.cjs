'use strict';
/** The tools of the desk: which are offered, what they answer and what they do. */

const { installBrowser, ok, loadModule } = require('./kit.cjs');

// Most tool definitions wait behind `load_tools`, to keep requests small. A tool that is in neither place can't be
// used, and nothing shows it.
const checkToolBudget = () => {
    const desk = loadModule('src/services/analysis/DeskToolsService.ts');
    const defs = desk.DESK_TOOL_DEFINITIONS.map(d => d.function.name);
    const initial = [...desk.INITIAL_DESK_TOOL_NAMES];
    const aliases = [...(desk.SILENT_LEGACY_TOOL_ALIASES ?? [])];
    const loadable = desk.loadableDeskToolNamesFor(true, 'all');
    const narrow = desk.loadableDeskToolNamesFor(true, ['get_market_packet']);
    const text = desk.loadableDeskToolNamesFor(false, 'all');
    const ungranted = desk.loadableDeskToolNamesFor(true, undefined);
    const catalogue = desk.buildDeskToolCatalogue(loadable);
    const initialChars = desk.DESK_TOOL_DEFINITIONS
        .filter(d => initial.includes(d.function.name))
        .reduce((n, d) => n + JSON.stringify(d).length, 0);
    const totalChars = desk.DESK_TOOL_DEFINITIONS.reduce((n, d) => n + JSON.stringify(d).length, 0);

    ok('desk budget: every initial name is a real desk tool', initial.every(n => defs.includes(n)));
    ok('desk budget: the initial set carries no duplicate', new Set(initial).size === initial.length);
    ok('desk budget: lean turn-1 initial core set stays <= 20 tools', initial.length <= 20, `${initial.length}`);
    ok('desk budget: silent legacy aliases stay dispatchable but hidden from initial and catalogue',
        aliases.length >= 6 && aliases.every(n => defs.includes(n) && !initial.includes(n) && !loadable.includes(n)),
        JSON.stringify(aliases));
    ok('desk budget: the loader is not itself a desk tool', !defs.includes('load_tools'));
    ok('desk budget: a native turn that HOLDS the full toolset defers exactly the non-alias rest',
        loadable.length === defs.length - initial.length - aliases.length,
        `${loadable.length} vs ${defs.length - initial.length - aliases.length}`);
    ok('desk budget: a seat with no grant defers nothing - the default is closed',
        ungranted.length === 0, JSON.stringify(ungranted));
    // A list grants what it names. No list, or an empty one, grants nothing.
    ok('seat grant: a list grants exactly what it names',
        desk.seatAllows(['skill_write'], 'skill_write')
        && !desk.seatAllows(['skill_write'], 'repo_edit'));
    ok('seat grant: "all" grants everything - said out loud, by whoever configured the seat',
        desk.seatAllows('all', 'skill_write') && desk.seatAllows('all', 'repo_edit'));
    ok('seat grant: NO grant grants nothing - the default is closed',
        !desk.seatAllows(undefined, 'skill_write') && !desk.seatAllows(undefined, 'repo_edit'));
    ok('seat grant: an EMPTY list grants nothing - it is not an unrestricted seat',
        !desk.seatAllows([], 'skill_write') && !desk.seatAllows([], 'repo_edit'));
    ok('seat grant: a restricted seat is one with a list, whatever its length',
        desk.seatIsRestricted([]) && desk.seatIsRestricted(['x'])
        && !desk.seatIsRestricted('all') && !desk.seatIsRestricted(undefined));
    ok('desk budget: the catalogue covers every deferrable tool exactly once',
        catalogue.split('\n').length === loadable.length
        && loadable.every(n => catalogue.includes(`- ${n}:`)));
    ok('desk budget: the catalogue never offers the loader itself', !catalogue.includes('load_tools'));
    ok('desk budget: a seat restricted to initial tools has nothing to load',
        narrow.length === 0, JSON.stringify(narrow));
    ok('desk budget: a text-protocol turn never defers', text.length === 0);
    ok('desk budget: the skill reader the prompt orders is on the initial wire',
        initial.includes('skill_view'));
    // Models without tool calls send plain text. It must fill the tool's one text field, whatever that field is called.
    const bareSkill = desk.parseTextToolCalls('<tool_call name="skill_view">book-range-fade-boundaries</tool_call>');
    ok('desk text calls: a bare skill body fills `skill`, never a web-shaped `query`',
        bareSkill.length === 1 && bareSkill[0].arguments.skill === 'book-range-fade-boundaries'
        && !('query' in bareSkill[0].arguments), JSON.stringify(bareSkill));
    ok('desk text calls: a bare web search keeps `query`',
        desk.parseTextToolCalls('<tool_call name="web_search">btc funding</tool_call>')[0]?.arguments.query === 'btc funding');
    ok('desk text calls: explicit JSON is passed through unchanged',
        desk.parseTextToolCalls('<tool_call name="skill_view">{"slug":"x"}</tool_call>')[0]?.arguments.slug === 'x');
    ok('desk text calls: a multi-argument tool with a bare body is bounced, not guessed',
        desk.parseTextToolCalls('<tool_call name="remember">a durable fact</tool_call>').length === 0
        && /JSON object/.test(desk.malformedToolCallReason('<tool_call name="remember">a durable fact</tool_call>') || ''));
    ok('desk budget: the initial set is a minority of the schema bytes',
        initialChars * 2 < totalChars, `${initialChars}/${totalChars}`);
    // The chip shows the trader what the model wrote and where. An observed note counts as context, not as a rule.
    const observedChip = desk.toolActionFromResult('write_memory_note', true,
        JSON.stringify({ where: 'reflections/fade-1600.md', tag: 'observed' }), 'seat');
    ok('desk: the observed write chip names the file and says context-only',
        !!observedChip && observedChip.label.includes('reflections/fade-1600.md')
        && /context only/i.test(observedChip.review),
        JSON.stringify(observedChip));
    const amendChip = desk.toolActionFromResult('amend_memory', true,
        JSON.stringify({ file: 'no-weekends.md' }), 'seat');
    ok('desk: the amendment chip names the file and the log Undo',
        !!amendChip && amendChip.label.includes('no-weekends.md') && /Undo/.test(amendChip.review),
        JSON.stringify(amendChip));
};

// Candle times are already in milliseconds. Multiplied again they give dates that look real but are years away.
const checkCandleRowTimes = () => {
    const { compactKlineRow, fullKlineRow } = loadModule('src/utils/klineRows.ts');
    const { phtStamp } = loadModule('src/utils/timezone.ts');
    const ms = Date.UTC(2026, 10, 2, 12, 0); // Nov 2 2026 12:00 UTC = 20:00 PHT
    const k = { time: ms, open: 77850, high: 77860, low: 77840, close: 77855, volume: 12.4 };
    const compact = compactKlineRow(k);
    const full = fullKlineRow(k);
    const right = phtStamp(ms);
    const doubled = phtStamp(ms * 1000);
    ok('kline rows: the PHT stamp is the millisecond epoch, not epoch × 1000',
        compact.startsWith(right) && full.startsWith(right), `${compact} / ${full}`);
    ok('kline rows: the old double conversion is measurably different',
        doubled !== right && !compact.startsWith(doubled), `right=${right}, doubled=${doubled}`);
};

// The chip under a tool call must not scale numbers again: `winRate` is already 0 to 100, and `openInterest` counts
// contracts while `openInterestValue` is in USDT.
const checkToolChips = () => {
    const desk = loadModule('src/services/analysis/DeskToolsService.ts');
    const setup = desk.digestToolResult('get_setup_history_stats', true, JSON.stringify({
        sample: 20, wins: 11, losses: 9, winRate: 55,
    }));
    ok('desk digest: a win rate is not multiplied by 100 twice',
        /55% win/.test(setup) && !/5500/.test(setup), setup);
    const deriv = desk.digestToolResult('get_derivatives', true, JSON.stringify({
        fundingRate: 0.0001,
        openInterest: 123456,
        openInterestValue: 7_800_000_000,
    }));
    ok('desk digest: OI is the USDT value and funding is a percentage',
        /OI \$7800M/.test(deriv) && /funding 0\.0100%/.test(deriv)
        && !/123456/.test(deriv), deriv);
};

// Every action of an agent is defined once, and the executor accepts each one that is offered.
const checkAgentActions = () => {
    const desk = loadModule('src/services/analysis/DeskToolsService.ts');
    const kinds = loadModule('src/utils/toolKinds.ts');
    const HANDS = ['set_chart_timeframe', 'toggle_chart_study', 'correct_trade_outcome', 'update_trade', 'close_trade', 'run_review', 'propose_risk_change'];
    const defs = desk.DESK_TOOL_DEFINITIONS.map(d => d.function.name);
    const chartActions = desk.CHART_ACTION_TOOL_DEFS.map(d => d.function.name);
    const wire = [...kinds.DESK_TOOL_NAMES];
    const tradeTools = [...new Set([...wire, ...chartActions])];
    const defOf = n => [...desk.DESK_TOOL_DEFINITIONS, ...desk.CHART_ACTION_TOOL_DEFS].find(d => d.function.name === n);

    ok('agent hands: all six are defined exactly once across the two definition sources',
        HANDS.every(n => defs.filter(x => x === n).length + chartActions.filter(x => x === n).length === 1),
        JSON.stringify(HANDS.map(n => n + ': defs=' + defs.filter(x => x === n).length + ' chart=' + chartActions.filter(x => x === n).length)));
    ok('agent hands: every hand is in the trade seat allow-list, so the offer and the executor agree',
        HANDS.every(n => tradeTools.includes(n)), JSON.stringify(HANDS.filter(n => !tradeTools.includes(n))));
    ok('agent hands: every hand is a closed object schema naming fields that exist',
        HANDS.every(n => {
            const p = defOf(n) && defOf(n).function.parameters;
            return !!p && p.type === 'object' && p.additionalProperties === false
                && Array.isArray(p.required) && p.required.length > 0
                && p.required.every(r => r in p.properties);
        }));
    ok('agent hands: the AUTHORITY changes say GATED where the model reads it',
        ['update_trade', 'close_trade', 'propose_risk_change'].every(n => /GATED/.test(defOf(n).function.description)));
    ok('agent hands: an authority change cannot be called without a plan id and a reason',
        ['update_trade', 'close_trade'].every(n => {
            const req = defOf(n).function.parameters.required;
            return req.includes('planId') && req.includes('reason');
        }));
    ok('agent hands: run_review changes nothing and says so',
        /READ-ONLY/i.test(defOf('run_review').function.description));
    ok('agent hands: propose_session_plan offers an optional YYYY-MM-DD dateKey',
        (() => {
            const p = defOf('propose_session_plan').function.parameters;
            const d = p.properties.dateKey;
            return !!d && d.type === 'string' && /^\^\\d\{4\}/.test(String(d.pattern || ''))
                && !p.required.includes('dateKey');
        })());
    ok('agent hands: every catalogue routing hint names a real tool (drift guard)',
        (() => {
            const hints = desk.ROUTING_HINTS || {};
            const names = new Set([...defs, ...chartActions]);
            const bad = Object.keys(hints).filter(k => !names.has(k));
            // A hint may name other tools, and those must exist.
            const textual = Object.values(hints).join(' ').match(/[a-z_]{4,}/g) || [];
            const ghostTexts = [...new Set(textual)].filter(t => names.has(t) === false && /^(use|the|for|is|and|with|from|when|into|onto|this|that|lines|values|named|studies|computed|demand|table|per|coin|read|rate|quick|incl|worst|lesson|sample|conditioned|wilson|refuses|thin|samples|structure|playbooks|chart|patterns|scan|market|wide|all|summaries|session|derivatives|candle|rows|formations|timeframe|presenting|card|draws|marks|entry|stop|targets|without|trade|these|shows|instead|calls|three|rotation|failed|spring|utad|sweep|shift|full|usdt|shape|one|symbol|graphs?|its|own|drawing|marked)$/i.test(t) === false);
            return bad.length === 0 && ghostTexts.length === 0, `bad=${bad} ghosts=${ghostTexts.slice(0, 6)}`;
        })());
};

// The agent's actions, run by the real executor. No chat is open here, so a correct call stops when it writes to the
// chat, which shows that it was accepted.
const checkActionExecutor = async () => {
    installBrowser();
    const desk = loadModule('src/services/analysis/DeskToolsService.ts');
    // A correction needs a trade that is in the journal.
    const ctx = { defaultSymbol: 'BTCUSDT', allowedTools: 'all', trades: [{ id: 't9', outcome: 'WIN' }] };
    const call = (name, args) => ({ id: 'probe', name, arguments: args });

    const badTf = await desk.executeDeskTool(call('set_chart_timeframe', { interval: '7m' }), ctx);
    ok('agent hands executor: an unknown timeframe is refused by name, with the real list',
        badTf.ok === false && /7m/.test(badTf.content) && /1D/.test(badTf.content), badTf.content);

    const noArg = await desk.executeDeskTool(call('set_chart_timeframe', {}), ctx);
    ok('agent hands executor: a missing argument is refused, never defaulted',
        noArg.ok === false && /interval is required/.test(noArg.content), noArg.content);

    const realTf = await desk.executeDeskTool(call('set_chart_timeframe', { interval: '1h' }), ctx);
    ok('agent hands executor: a real timeframe writes the session row and says what moved',
        realTf.ok === true && /CHART TIMEFRAME/.test(realTf.content) && /-> 1h/.test(realTf.content), realTf.content);

    const sameTf = await desk.executeDeskTool(call('set_chart_timeframe', { interval: '1h' }), ctx);
    ok('agent hands executor: setting the frame it is already on changes nothing',
        sameTf.ok === true && /ALREADY 1h/.test(sameTf.content), sameTf.content);

    const badStudy = await desk.executeDeskTool(call('toggle_chart_study', { id: 'nope', enabled: true }), ctx);
    ok('agent hands executor: an unknown study is refused by name, with the real list',
        badStudy.ok === false && /nope/.test(badStudy.content) && /volumeProfile/.test(badStudy.content), badStudy.content);

    const badFlag = await desk.executeDeskTool(call('toggle_chart_study', { id: 'rsi', enabled: 'yes' }), ctx);
    ok('agent hands executor: a non-boolean enabled is refused, not coerced',
        badFlag.ok === false && /must be true or false/.test(badFlag.content), badFlag.content);

    // RSI starts off, so turning it on is a real change. A change is announced, and no change says so.
    const realStudy = await desk.executeDeskTool(call('toggle_chart_study', { id: 'rsi', enabled: true }), ctx);
    ok('agent hands executor: a real study write is announced, not silently dropped',
        realStudy.ok === true && /RSI/.test(realStudy.content) && /ON/.test(realStudy.content), realStudy.content);

    // It records a proposal and never writes the trade.
    const badOutcome = await desk.executeDeskTool(call('correct_trade_outcome', { tradeId: 't9', outcome: 'MAYBE', reason: 'r' }), ctx);
    ok('agent hands executor: a correction with an unknown outcome is refused',
        badOutcome.ok === false && /WIN or LOSS/.test(badOutcome.content), badOutcome.content);
    const noField = await desk.executeDeskTool(call('correct_trade_outcome', { tradeId: 't9', reason: 'r' }), ctx);
    ok('agent hands executor: a correction that changes nothing is refused',
        noField.ok === false && /at least one field/.test(noField.content), noField.content);
    const okCorrection = await desk.executeDeskTool(call('correct_trade_outcome', { tradeId: 't9', outcome: 'LOSS', reason: 'the fill contradicts the record' }), ctx);
    ok('agent hands executor: a real correction is PROPOSED, not written',
        okCorrection.ok === true && /CORRECTION PROPOSED/.test(okCorrection.content) && /t9/.test(okCorrection.content), okCorrection.content);
    const ghost = await desk.executeDeskTool(call('correct_trade_outcome', { tradeId: 'ghost-row', outcome: 'LOSS', reason: 'r' }), ctx);
    ok('agent hands executor: a correction for a row that does not exist is refused',
        ghost.ok === false && /no journal row/.test(ghost.content), ghost.content);

    // These record a proposal and never act.
    const badLevel = await desk.executeDeskTool(call('update_trade', { planId: 'p9', reason: 'r' }), ctx);
    ok('agent hands executor: a level change that moves nothing is refused',
        badLevel.ok === false && /at least one level/.test(badLevel.content), badLevel.content);
    const okUpdate = await desk.executeDeskTool(call('update_trade', { planId: 'p9', stopLoss: 2, reason: 'structure moved' }), ctx);
    ok('agent hands executor: a level change is PROPOSED, not applied',
        okUpdate.ok === true && /LEVEL CHANGE PROPOSED/.test(okUpdate.content) && /p9/.test(okUpdate.content), okUpdate.content);
    const okClose = await desk.executeDeskTool(call('close_trade', { planId: 'p9', reason: 'thesis broken' }), ctx);
    ok('agent hands executor: a close is PROPOSED, not applied',
        okClose.ok === true && /CLOSE PROPOSED/.test(okClose.content) && /p9/.test(okClose.content), okClose.content);
    const noPlan = await desk.executeDeskTool(call('close_trade', { reason: 'r' }), ctx);
    ok('agent hands executor: an authority change without a plan id is refused',
        noPlan.ok === false && /plan id/.test(noPlan.content), noPlan.content);

    // `run_review` only reads. Its answer is plain JSON, so that it can be shortened safely, and never the whole stored
    // analysis.
    const review = await desk.executeDeskTool(call('run_review', { scope: 'weekly' }), ctx);
    ok('agent hands executor: a weekly review returns a JSON envelope, read-only',
        review.ok === true && /"scope":\s*"weekly"/.test(review.content) && /"report"/.test(review.content), review.content.slice(0, 120));
    const reviewTrade = await desk.executeDeskTool(call('run_review', { scope: 'trade', tradeId: 'nope' }), ctx);
    ok('agent hands executor: a trade review with an unknown id is refused by name',
        reviewTrade.ok === false && /nope/.test(reviewTrade.content), reviewTrade.content);
    const reviewRow = await desk.executeDeskTool(call('run_review', { scope: 'trade', tradeId: 't9' }), ctx);
    ok('agent hands executor: a trade review returns the compact record, never the raw row',
        reviewRow.ok === true && /"record"/.test(reviewRow.content) && /"outcome"/.test(reviewRow.content)
        && !/"analysis"\s*:/.test(reviewRow.content), reviewRow.content.slice(0, 160));

    // The plan keeps the date the model gave, and never becomes one for today.
    const planArgs = { focusPairs: ['BTCUSDT'], sessionBias: 'Long', invalidations: ['low breaks'], maxTrades: 2, maxLossR: 1, reason: 'dated bounds' };
    const datedPlan = await desk.executeDeskTool(call('propose_session_plan', { ...planArgs, dateKey: '2026-11-20' }), ctx);
    ok('agent hands executor: propose_session_plan round-trips an explicit dateKey',
        datedPlan.ok === true && /for 2026-11-20:/.test(datedPlan.content), datedPlan.content);
    const badDatePlan = await desk.executeDeskTool(call('propose_session_plan', { ...planArgs, dateKey: '20-11-2026' }), ctx);
    ok('agent hands executor: a malformed dateKey is refused, not retargeted to today',
        badDatePlan.ok === false && /YYYY-MM-DD/.test(badDatePlan.content), badDatePlan.content);

    // Both statistics tools give the same range and the same warning for a small sample.
    const statsCtx = { defaultSymbol: 'BTCUSDT', allowedTools: 'all', trades: [
        { id: 's1', outcome: 'WIN', analysis: { coinName: 'ETHUSDT', direction: 'Long' } },
        { id: 's2', outcome: 'LOSS', analysis: { coinName: 'ETHUSDT', direction: 'Long' } },
    ] };
    const statsThin = await desk.executeDeskTool(call('get_setup_history_stats', { symbol: 'ETHUSDT', direction: 'Long' }), statsCtx);
    ok('agent hands executor: a thin-sample stats read carries the Wilson CI and the floor warning',
        statsThin.ok === true && /"wilson95"/.test(statsThin.content) && /thinSampleNote/.test(statsThin.content)
        && /setup_base_rate refuses/.test(statsThin.content), statsThin.content.slice(0, 200));

    // It records a proposal and never writes a setting.
    const badTarget = await desk.executeDeskTool(call('propose_risk_change', { target: 'killSwitch', value: 5, reason: 'r' }), ctx);
    ok('agent hands executor: a risk change for an unknown target is refused',
        badTarget.ok === false && /known target/.test(badTarget.content), badTarget.content);
    const noReason = await desk.executeDeskTool(call('propose_risk_change', { target: 'riskPercent', value: 0.5 }), ctx);
    ok('agent hands executor: a risk change without a reason is refused',
        noReason.ok === false && /reason/.test(noReason.content), noReason.content);
    const riskOk = await desk.executeDeskTool(call('propose_risk_change', { target: 'riskPercent', value: 0.5, reason: 'the regime tightened' }), ctx);
    ok('agent hands executor: a risk change is PROPOSED, not applied',
        riskOk.ok === true && /RISK CHANGE PROPOSED/.test(riskOk.content) && /tighten/.test(riskOk.content), riskOk.content);
    const riskLoosen = await desk.executeDeskTool(call('propose_risk_change', { target: 'riskPercent', value: 2, reason: 'the regime eased' }), ctx);
    ok('agent hands executor: a LOOSENING risk change is proposed as loosen',
        riskLoosen.ok === true && /loosen/.test(riskLoosen.content), riskLoosen.content);
    const riskPreset = await desk.executeDeskTool(call('propose_risk_change', { target: 'guardPreset', value: 'ftmo', reason: 'r' }), ctx);
    ok('agent hands executor: a guard-preset change is proposed with the preset name',
        riskPreset.ok === true && /guardPreset/.test(riskPreset.content), riskPreset.content);
};

module.exports = [checkToolBudget, checkCandleRowTimes, checkToolChips, checkAgentActions, checkActionExecutor];
