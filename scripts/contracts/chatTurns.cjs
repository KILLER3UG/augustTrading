'use strict';
/** One turn of a chat: thinking, tools, models and the chat on screen. */

const fs = require('fs');
const path = require('path');
const {
    ok, ROOT, walk, installStorage, readSource, readDeskSources, readDeskModule, loadModule, readChatSurface,
} = require('./kit.cjs');

// The model's thinking must not appear in the answer, in any of its spellings, and an unfinished tag must not hold the
// text back.
const checkThinkingGate = () => {
    const ts = loadModule('src/utils/thinkingSplit.ts');
    const drive = (chunks) => {
        const gate = ts.createThinkingStreamGate();
        let visible = '';
        let thinking = '';
        const perChunk = [];
        for (const chunk of chunks) {
            const res = gate.push(chunk);
            visible += res.visible;
            thinking += res.thinking;
            perChunk.push(res.visible);
        }
        const tail = gate.flush();
        return { visible: visible + tail.visible, thinking: thinking + tail.thinking, perChunk };
    };
    for (const [name, open, close] of [
        ['think', ['<thi', 'nk>'], ['</thi', 'nk>']],
        ['thinking', ['<thin', 'king>'], ['</thin', 'king>']],
        ['thought', ['<thou', 'ght>'], ['</thou', 'ght>']],
        ['reasoning', ['<reas', 'oning>'], ['</reas', 'oning>']],
        ['pipe-thought', ['<|tho', 'ught|>'], ['<|/tho', 'ught|>']],
    ]) {
        const r = drive([...open, 'hidden ' + name, ...close, 'Shown ' + name]);
        ok(`thinking gate: ${name} split across chunks never paints a tag fragment`,
            r.visible === 'Shown ' + name && r.thinking === 'hidden ' + name
            && r.perChunk[0] === '' && !/<\/?think|<\|\/?(?:think|thought)/i.test(r.visible));
    }
    const exact = drive(['<thinking', '>hidden', '</thinking>', 'Answer']);
    ok('thinking gate: a chunk ending exactly at a tag name is buffered until `>`',
        exact.perChunk[0] === '' && exact.thinking === 'hidden' && exact.visible === 'Answer');
    const math = drive(['BTC <', ' 60000 and R:R <', ' 2.0', ' and <t', 'arget done']);
    ok('thinking gate: a non-tag `<t` releases on the next chunk, not at `>`',
        math.visible === 'BTC < 60000 and R:R < 2.0 and <target done' && math.thinking === ''
        && math.perChunk[3] === ' and ' && math.perChunk[4] === '<target done');
    const settled = ts.extractAndStripThinkBlocks('<|thought|>hidden<|/thought|>Shown');
    ok('thinking gate: the settled parser strips the same pipe-thought dialect',
        settled.visible === 'Shown' && settled.leaked === 'hidden');
};

// Connections between parts, read from the source: changing chats, tools, and the lists of prompts and grants.
const checkChatConnections = () => {
    const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
    const desk = loadModule('src/services/analysis/DeskToolsService.ts');
    const tk = loadModule('src/utils/toolKinds.ts');
    const deskSrc = readDeskSources();
    const surfaceSrc = readChatSurface();
    const surfaceMatch = /export const CHAT_SURFACE_TOOLS = \[([\s\S]*?)\n\];/.exec(surfaceSrc);
    const surfaceNames = surfaceMatch
        ? [...surfaceMatch[1].split('\n').map(l => l.split('//')[0]).join('\n').matchAll(/'([^']+)'/g)].map(x => x[1])
        : [];
    const curated = read('src/services/learning/curatedMemory/promptSnapshot.ts');
    ok('pass2: a named session-boundary re-prime exists (frozen stays per-session)',
        /reprimeCuratedMemorySnapshotForSession\s*=/.test(curated)
        && /primeCuratedMemorySnapshot\(username\)/.test(curated));

    const store = read('src/services/trade/liveChats/openAndClose.ts');
    // `open` is the only place that sets the active chat, and it refreshes the memory.
    const setters = (store.match(/state\.activeId = /g) || []).length;
    ok('pass2: New Chat, session switch and conversation bind ALL re-prime the snapshot',
        setters === 1 && /state\.activeId = id;\s*refreshMemoryForPrompt\(\);/.test(store) && /import\('\.\.\/\.\.\/learning\/curatedMemory\/promptSnapshot'\)/.test(store));

    const search = read('src/services/trade/sessionSearchTool.ts');
    ok('pass2: session_search reads both homes and tags each hit by surface',
        /searchAllSessionsForTool\s*=/.test(search)
        && /searchChatHistory\(query, username, limit\)/.test(search)
        && /surface: 'chat'/.test(search) && /surface: 'desk'/.test(search)
        && /formatUnifiedSessionSearchDigest\s*=/.test(search));
    ok('pass2: the tool executor calls the unified search under the 3000-char budget',
        /await searchAllSessionsForTool\(/.test(deskSrc)
        && /formatUnifiedSessionSearchDigest\(result, TOOL_BUDGETS\.session_search \?\? 3000\)/.test(deskSrc));

    const surface = surfaceSrc;
    ok('pass2: a Chat-surface settled turn feeds BOTH learning passes off the hot path',
        /maybeRunAgentLearningPass\(\{/.test(surface) && /maybeRunMemoryDreamIfDue\(\)/.test(surface)
        && /!final\.interrupted && !final\.steered/.test(surface));
    const dream = read('src/services/learning/memoryDream/gatherExperience.ts');
    ok('pass2: Dream eligibility counts canonical Chat conversations, deduped against dock sessions',
        /profile\?\.conversations \?\? \[\]/.test(dream) && /boundIds\.has\(c\.id\)/.test(dream));

    const skills = read('src/services/learning/skills/manageSkill.ts');
    ok('pass2: skill undo restores the prior SKILL.md bytes AND the sidecar',
        /undoSkillManageMutation\s*=/.test(skills)
        && /priorFileContent: skill\?\.file\.content \?\? null/.test(skills)
        && /updateMemoryFile\(current\.file\.id/.test(skills)
        && /deleteSkillFile\(snapshot\.slug, username\)/.test(skills)
        && /undoSkillMetaSnapshot\(snapshot\.priorMeta, username\)/.test(skills));

    ok('pass2: a refused tool call twice consecutively ends the loop with a structured notice',
        /detectConsecutiveToolFailures\s*=/.test(deskSrc)
        && /kind: 'tool_stall'/.test(deskSrc) && /same_tool_failed_twice/.test(deskSrc)
        && /callOutcomeHistory/.test(deskSrc));

    const wiring = read('src/services/learning/learningPassWiring.ts');
    ok('pass2: the background writer consults the durable rejected list before emitting',
        /isRejectedFingerprint\(fingerprintArgs\)/.test(wiring));
    const opt = read('src/services/selfMod/promptRevision/decisions.ts') + read('src/services/selfMod/promptRevision/pass.ts');
    ok('pass2: an O-150 dismissal is recorded AND skipped on later passes',
        /recordRejectedFingerprint\(/.test(opt) && /isRejectedFingerprint\(/.test(opt));

    const plan = read('src/services/trade/turnPlan.ts');
    const gate = readDeskModule('toolPrompts.ts');
    ok('pass2: update_plan is capped 1-12 with unique ids and a strict multi-step prompt gate',
        /PLAN_MAX_STEPS = 12/.test(plan) && /seen\.has\(id\)/.test(plan)
        && /PLANNING GATE/.test(gate) && /NEVER call it on a simple question/.test(gate));
    ok('pass2: update_plan is a real tool on BOTH seats with its own budget and dispatch',
        desk.DESK_TOOL_DEFINITIONS.some(d => d.function.name === 'update_plan')
        && tk.DESK_TOOL_NAMES.includes('update_plan')
        && surfaceNames.includes('update_plan')
        && /update_plan: 800/.test(deskSrc)
        && /async update_plan\(/.test(readDeskModule('handlers/conversationHandlers.ts'))
        && /clearTurnPlan\(sessionId \?\? ''\)/.test(deskSrc));

    const initial = readDeskModule('definitions.ts').slice(readDeskModule('definitions.ts').indexOf('INITIAL_DESK_TOOL_NAMES'), readDeskModule('definitions.ts').indexOf('LOAD_TOOLS_DEFINITION'));
    ok('pass2: the legacy session reader is deferred, not deleted — still granted and executable',
        !/^\s*'memory_search_sessions',/m.test(initial)
        && tk.DESK_TOOL_NAMES.includes('memory_search_sessions')
        && /memory_search_sessions: searchPastChats/.test(readDeskModule('handlers/conversationHandlers.ts')));

    const runner = read('src/services/trade/chatTurn/seatTurn.ts');
    ok('pass2: BOTH seats thread their session id into the executor — the pill cannot key on default',
        /sessionId: turn\.sid|sessionId: sid/.test(runner)
        && /sessionId: req\.sessionId \?\? undefined/.test(surface)
        && /sessionId: options\.sessionId \?\? null/.test(deskSrc)
        && /setTurnPlan\(context\.sessionId \?\? ''/.test(deskSrc));
    const clearCalls = (deskSrc.match(/clearTurnPlan\(sessionId \?\? ''\)/g) || []).length;
    ok('pass4: the plan is cleared on BOTH loop exits with the turn session key',
        clearCalls >= 2 && !/clearAllTurnPlans\(\)/.test(deskSrc));
    ok('pass4: the pill subscribes per resolved key — no global latest-plan cross-talk',
        /subscribeTurnPlanKey\s*=/.test(plan)
        && /getTurnPlan\s*=/.test(plan)
        && /subscribeTurnPlanKey\(planKey/.test(read('src/components/trade/TurnPlanPill.tsx'))
        && !/getLatestTurnPlan\(\)/.test(read('src/components/trade/TurnPlanPill.tsx')));
    ok('pass2: an undo records the refused NEW content in the writer\'s fingerprint shape',
        /rejectedContent/.test(read('src/services/learning/curatedMemory/editCuratedMemory.ts')) && /rejectedContent/.test(skills)
        && /content: r\.rejectedContent \?\? ''/.test(read('src/components/trade/timeline/writeReceipts.ts')));
};

// One model for everything: the one chosen in the message box. No other screen may have its own picker.
// Connections between parts, read from the source. How they behave is in `tests/`.
const checkChatWiring = () => {
    const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
    const turn = readChatSurface();
    ok('pass4: the per-turn goal hint is appended AFTER the static prefix',
        /let goalTriggerHint = ''/.test(turn)
        && /PAPER_TRADING_PROMPT, goalTriggerHint/.test(turn)
        && !/goalsBlock = \[goalsBlock, `A goal's trigger/.test(turn));
    const desk = readDeskSources();
    ok('pass4: a throwing UI listener cannot abort a live tool round',
        /onResult: r => \{/.test(desk) && /onResult listener threw; tool round continues/.test(desk));
    ok('pass4: stall detection ignores transient data-unavailable and same-round repeats',
        /!r\.dataUnavailable && \(!r\.ok \|\| r\.refused\)/.test(desk)
        && /last\.round === prev\.round/.test(desk));
    const sessions = read('src/services/trade/chatSessions.ts');
    const search = read('src/services/trade/sessionSearchTool.ts');
    ok('pass4: session search parses once per store revision and keeps a bounded top-K',
        /parsedCacheRef/.test(sessions) && /cachedSessions\(\)/.test(sessions)
        && /betterHit/.test(search) && /hits\.length < limit/.test(search));
    const boot = ['useUserProfileLoader.ts', 'profileLoader/profileServices.ts', 'profileLoader/backgroundUpkeep.ts']
        .map((p) => read(`src/hooks/${p}`)).join('\n');
    ok('pass4: cold boot overlaps curated reads and defers maintenance off the paint path',
        /const memoryReady = readMemoryFiles\(username, isStale\);/.test(boot)
        && /await primeCuratedMemorySnapshot\(username\);/.test(boot)
        && /await migrateLegacyNotebookToCuratedMemory\(username\);/.test(boot)
        && /await started\.memoryReady;/.test(boot)
        && /deferred maintenance failed/.test(boot));
    const store = read('src/services/trade/liveChats/streaming.ts');
    ok('pass4: streaming publishes are coalesced to one frame flush',
        /onNextFrame\(\(\) => flushEphemeral\(id\)\)/.test(store) && /requestAnimationFrame\(run\)/.test(store));
    const paperTab = read('src/components/settings/tabs/PaperTab.tsx');
    ok('pass4: a quarantined corrupt paper account is surfaced in Settings → Paper',
        /getPaperCorruptionWarning/.test(paperTab)
        && /data-testid="paper-corruption-warning"/.test(paperTab));
    const wiring = read('src/services/learning/learningPassWiring.ts');
    const optimizer = read('src/services/selfMod/promptRevision/pass.ts');
    ok('pass4: a degraded rejection store fails CLOSED in both background callers',
        /write withheld/.test(wiring) && /catch \(e\) \{[^}]*no proposal was made[^}]*return true;/.test(optimizer));
    const pipeline = read('src/hooks/analysisPipeline/streamAnswer.ts');
    ok('pass5: ordinary live-market Chat turns resolve grounding without the Full-analysis button',
        /shouldRequireTools\(prompt, fullAnalysis\)/.test(pipeline)
        && /export const shouldRequireTools/.test(turn)
        && /groundingNotice\(/.test(turn)
        && /export const UNGROUNDED_CLAIM_NOTICE/.test(turn));
    const rc = read('src/services/providers/reasoningControls.ts');
    ok('pass5: custom chat_completions providers get a typed custom-effort wire route',
        /genericEffort: isChat/.test(rc)
        && /CUSTOM_EFFORT_ROUTE/.test(rc)
        && /'custom-effort'/.test(read('src/types/provider.ts')));
    const timeline = read('src/components/trade/panels/ChatWorkTimeline.tsx');
    const thought = read('src/components/shared/AnalyzedRow.tsx');
    const reason = read('src/components/shared/ReasoningRow.tsx');
    ok('pass5: a settled 0-tool reasoning turn uses the one shared Thought-for label',
        /export const thoughtForLabel/.test(thought)
        && /thoughtForLabel/.test(reason)
        && /settledLabel="thoughtFor"/.test(timeline));
    const fab = read('src/components/shared/JumpToLatestFab.tsx');
    const panel = read('src/components/trade/TradeChatPanel.tsx');
    ok('pass5: the jump control sits in a reserved gutter, not over the scroller',
        /absolute bottom-1/.test(fab)
        && /flex min-h-0 flex-1 flex-col pb-10/.test(panel));
    const menu = ['MenuHeader', 'EffortSlider', 'ModelRowButton']
        .map((p) => read(`src/components/shared/modelMenu/${p}.tsx`)).join('\n');
    ok('pass4: the reference selector keeps the pinned search, slider and star contracts',
        /data-testid="model-picker-search"/.test(menu)
        && /data-testid="effort-slider"/.test(menu)
        && /Star \$\{row\.label\}/.test(menu));
};

const checkOneModel = async () => {
    installStorage();
    const am = loadModule('src/services/infrastructure/ActiveModelConfig.ts');
    localStorage.removeItem('casual_chat_model');
    localStorage.removeItem('provider_configs_v1');
    ok('active model: no composer pick reads as empty', am.activeModelPair() === '');
    localStorage.setItem('casual_chat_model', 'prov-b::model-2');
    ok('active model: the composer pick reads back', am.activeModelPair() === 'prov-b::model-2');

    const mk = (id, selectedModel, models) => ({ id, name: id.toUpperCase(), apiKey: 'k', baseUrl: 'https://x/v1', apiFormat: 'chat_completions', isEnabled: true, isBuiltIn: false, models, selectedModel });
    const ready = [mk('prov-a', 'model-1', ['model-1', 'model-2']), mk('prov-b', 'model-2', ['model-2'])];
    const ordered = await am.orderReadyByActiveModel(ready);
    ok('active model: the composer pick LEADS the background candidate order',
        ordered[0].id === 'prov-b' && ordered[1].id === 'prov-a');
    localStorage.setItem('casual_chat_model', 'prov-a::model-2');
    localStorage.setItem('provider_configs_v1', JSON.stringify([mk('prov-a', 'model-1', ['model-1', 'model-2'])]));
    const picked = await am.pickActiveModelConfig();
    ok('active model: the pick overrides the provider selectedModel',
        !!picked && picked.id === 'prov-a' && picked.selectedModel === 'model-2');
    localStorage.setItem('casual_chat_model', 'prov-z::nope');
    ok('active model: a stale pick resolves to null (the caller falls back)',
        await am.pickActiveModelConfig() === null);

    // The picker is only in the three shared files, and the names of the removed ones are gone.
    const files = walk(path.join(ROOT, 'src/components'), { accept: (name) => /\.(tsx?|cjs)$/.test(name) })
        .map((file) => path.relative(ROOT, file));
    const allowed = new Set([
        'src/components/shared/ModelPicker.tsx',
        'src/components/shared/ModelMenu.tsx',
        'src/components/shared/ModelChip.tsx',
        'src/components/shared/flyoutLayout.ts',
        // This one chooses the models of a panel, so it is no second picker.
        'src/components/trade/TradeChatPanel.tsx',
    ]);
    const scattered = files
        .filter(f => !allowed.has(f.replace(/\\/g, '/')))
        .filter(f => /ModelPicker/.test(readSource(path.relative(ROOT, f))));
    ok('active model: no per-feature ModelPicker import outside the shared trio',
        scattered.length === 0, scattered.join(', '));
    const bannedLabels = files.filter(f => /Format model|Vision Model|Memory Model/.test(readSource(path.relative(ROOT, f))));
    ok('active model: the removed picker labels never return',
        bannedLabels.length === 0, bannedLabels.join(', '));

    // The indicators menu.
    const cis = loadModule('src/services/trade/chartIndicatorSettings.ts');
    const user = 'Contract User';
    localStorage.removeItem(`chart_indicators_v1_${user}`);
    const defaults = cis.readChartIndicatorSettings(user);
    ok('studies: the default chart is price + volume only',
        defaults.visible.volume === true && defaults.visible.ema20 === false && defaults.visible.cvd === false);
    const next = { visible: { ...defaults.visible, ema200: true, volume: false } };
    let calls = 0;
    let announced = null;
    const unsub = cis.subscribeChartIndicatorSettings((s) => { calls += 1; announced = s; });
    cis.writeChartIndicatorSettings(user, next);
    unsub();
    ok('studies: a write persists and is announced EXACTLY ONCE with the written value',
        calls === 1 && announced === next
        && cis.readChartIndicatorSettings(user).visible.ema200 === true
        && cis.readChartIndicatorSettings(user).visible.volume === false);
    localStorage.setItem(`chart_indicators_v1_${user}`, '{"visible":{"volume":true,"ema20":true,"bogus":true}}');
    const sanitized = cis.readChartIndicatorSettings(user);
    ok('studies: a partial or unknown blob never half-initialises the chart',
        sanitized.visible.ema20 === true && sanitized.visible.ema200 === false
        && sanitized.visible.bogus === undefined);
};

// The model's thinking in the chat, how skills are loaded, and the buttons for coin and timeframe.
const checkThinkingAndSkills = () => {
    const requestSource = (name) => readSource(`src/services/providers/request/${name}.ts`);
    const sseParserSrc = requestSource('sseParser');
    const directStreamSrc = requestSource('chatCompletions');
    ok('pass5: createBrowserSseParser promotes earlier batch.textDeltas on orphan </think>',
        /if\s*\(gated\.orphanClose\)\s*\{[\s\S]*?batch\.textDeltas\.length\s*=\s*0/.test(sseParserSrc));
    ok('pass5: reasoningPatchFor emits wire audit via onWireAudit',
        /options\?\.onWireAudit\?\.\(audit\)/.test(requestSource('thinking')));
    const devProxySrc = requestSource('devProxy');
    ok('reasoning proxy: custom tool streams send a separate leading reasoning system message',
        /const wireMessages = reasoningPreambleMessages\(config, messages, options\)/.test(devProxySrc)
        && /messages: wireMessages/.test(devProxySrc));

    const tsStatus = loadModule('src/utils/turnStatus.ts');
    ok('pass5: UNGROUNDED CLAIM is classified as a harness notice line',
        tsStatus.isHarnessNoticeLine('UNGROUNDED CLAIM: test') === true);

    const runnerSrc = readSource('src/services/trade/chatTurn/sendMessage.ts');
    const seatTurnSrc = readSource('src/services/trade/chatTurn/seatTurn.ts');
    ok('pass5: chatTurnRunner enforces shouldRequireTools and groundingNotice',
        /shouldRequireTools/.test(runnerSrc) && /FULL_ANALYSIS_MANDATE/.test(runnerSrc) && /groundingNotice\(\{/.test(seatTurnSrc));

    const tlSrc = readSource('src/components/trade/panels/ChatWorkTimeline.tsx');
    ok('pass5: 0-tool ReasoningRow uses turnStreaming and activity depends on reasoning.length',
        /reasoning\.length/.test(tlSrc) && /running=\{turnStreaming\}/.test(tlSrc));

    const chatPrompts = loadModule('src/constants/prompts/chatPrompts.ts');
    ok('thinking prompt: scratch work is routed to the reasoning channel or think tags',
        /reasoning channel/.test(chatPrompts.CHAT_SURFACE_SYSTEM_PROMPT)
        && /<think>\.\.\.<\/think>/.test(chatPrompts.CHAT_SURFACE_SYSTEM_PROMPT));

    const tradeChatContext = loadModule('src/services/trade/tradeChatContext.ts');
    ok('thinking prompt: the dock uses the same reasoning directive before tool calls',
        tradeChatContext.TRADE_CHAT_SYSTEM_PROMPT.includes(chatPrompts.REASONING_CHANNEL_PROMPT)
        && /think before calling them as well/.test(chatPrompts.REASONING_CHANNEL_PROMPT));

    const policy = require(path.join(ROOT, 'shared/reasoningFields.cjs'));
    const rc = loadModule('src/services/providers/reasoningControls.ts');
    const generic = { id: 'custom-generic', baseUrl: 'https://custom.example/v1', apiFormat: 'chat_completions', selectedModel: 'ernie-5.5-fl' };
    const genericParams = {};
    rc.applyReasoningToChatParams(generic, genericParams, { reasoningEffort: 'max' });
    ok('reasoning wire: generic custom Max uses portable high and asks for reasoning output',
        genericParams.reasoning_effort === 'high' && genericParams.reasoning_effort !== 'max'
        && genericParams.include_reasoning === true);
    ok('reasoning wire: the browser proxy shared patch also asks for reasoning output',
        rc.buildReasoningPatch(generic, 'max').patch.include_reasoning === true);

    const openRouter = { ...generic, id: 'custom-openrouter', baseUrl: 'https://openrouter.ai/api/v1', selectedModel: 'openai/gpt-5' };
    const openRouterParams = {};
    policy.requestReasoningSideChannel(openRouter, openRouterParams);
    rc.applyReasoningToChatParams(openRouter, openRouterParams, { reasoningEffort: 'max' });
    ok('reasoning wire: custom OpenRouter asks for reasoning and uses reasoning.effort',
        openRouterParams.include_reasoning === true
        && openRouterParams.reasoning && openRouterParams.reasoning.effort === 'high'
        && openRouterParams.reasoning_effort === undefined);

    const kilo = { ...generic, id: 'custom-kilo', baseUrl: 'https://ai-gateway.kilo.ai/api/v1' };
    const kiloParams = {};
    policy.requestReasoningSideChannel(kilo, kiloParams);
    rc.applyReasoningToChatParams(kilo, kiloParams, { reasoningEffort: 'max' });
    ok('reasoning wire: custom Kilocode asks for the separate reasoning channel',
        kiloParams.include_reasoning === true && kiloParams.reasoning_effort === 'high');

    // The desktop parser is Rust now: crates/august-core/src/sse/tests.rs ›
    // chat_completions_detail_arrays_survive_an_empty_alias_beside_tool_calls.
    ok('reasoning SSE: the desktop parser keeps its detail-array contract test',
        /fn chat_completions_detail_arrays_survive_an_empty_alias_beside_tool_calls\(\)/.test(readSource('crates/august-core/src/sse/tests.rs')));

    const coPopulated = policy.extractReasoningFields({
        reasoning: 'Shared.',
        reasoning_details: [{ text: 'Shared.' }, { text: 'Detail.' }, { summary: 'Summary.' }],
    });
    const splitContent = policy.splitChatContentPayload([
        { type: 'thinking', thinking: 'Hidden.' },
        { type: 'text', text: 'Visible.' },
    ]);
    ok('reasoning fallback: co-populated aliases merge and thinking blocks never become answer text',
        coPopulated === 'Shared.Detail.Summary.'
        && splitContent.text === 'Visible.' && splitContent.reasoning === 'Hidden.');

    const tauriConf = JSON.parse(readSource('src-tauri/tauri.conf.json'));
    ok('updater: the desktop feed stays pinned to the KILLER3UG/augustTrading GitHub releases',
        JSON.stringify(tauriConf.plugins?.updater?.endpoints) === JSON.stringify(['https://github.com/KILLER3UG/augustTrading/releases/latest/download/latest.json']));
    ok('reasoning bridge: buffered-tail forwarding stays wired',
        /unstreamedReasoningTail\(streamedReasoning, result\.reasoning\)/.test(requestSource('desktop')));

    ok('reasoning SDK: a complete message yielded by a non-streaming gateway is not treated as an empty delta',
        /const bufferedMessage = choice\?\.message;/.test(directStreamSrc)
        && /toolBuf\.push\(\{ tool_calls: bufferedMessage\.tool_calls \}\)/.test(directStreamSrc));

    const traceText = loadModule('src/utils/traceText.ts');
    const segments = traceText.splitReasoningAroundTools('R1\n[Desk tools] calling trade log…\n[Desk tools] trade log · 2 rows\nR2\n[Desk tools] calling market pulse…\n[Desk tools] market pulse · ready\nR3');
    const reasoningRowSrc = readSource('src/components/shared/ReasoningRow.tsx');
    // Each step of the thinking has its own row, closed until it is clicked.
    ok('reasoning timeline: every received tool-round segment is a collapsed step inside the work card',
        segments.length === 5 && segments[0] === 'R1' && segments[2] === 'R2' && segments[4] === 'R3'
        && /variant="step"/.test(tlSrc)
        && /useState\(defaultOpen && variant !== 'step'\)/.test(reasoningRowSrc)
        && !/live-thinking-peek/.test(tlSrc));

    const transcriptSrc = readSource('src/components/trade/panels/ChatTranscriptList.tsx')
        + readSource('src/components/trade/transcript/AnswerRow.tsx');
    ok('pass5: ChatTranscriptList does not mount automatic MemoryProvenanceStrip pre-loads',
        !/<MemoryProvenanceStrip/.test(transcriptSrc));

    const dockSrc = readSource('src/components/trade/TradeChatPanel.tsx');
    ok('pass5: TradeChatPanel does not pre-record index skills via recordSeatInjections',
        !/recordSeatInjections/.test(dockSrc)
        && !/recordSeatInjections/.test(readSource('src/components/trade/chatPanel/useSeatPrompt.ts')));

    const composerRowSrc = readSource('src/components/trade/panels/ComposerWorkspaceRow.tsx');
    ok('pass5: ComposerWorkspaceRow exposes composer Coin & Timeframe triggers',
        /data-testid="composer-symbol-trigger"/.test(composerRowSrc)
        && /data-testid="composer-timeframe-trigger"/.test(composerRowSrc));
};

module.exports = [checkThinkingGate, checkChatConnections, checkChatWiring, checkOneModel, checkThinkingAndSkills];
