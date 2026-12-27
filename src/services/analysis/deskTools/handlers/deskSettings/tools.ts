import { asString } from '../../internal';
import { rejectedResult } from '../../toolResults';
import type { DeskToolHandlers } from '../../types';
import { resolveExistingTargetProfile } from '../targetProfile';
import { writeMcp, writeProviders, writeRoster } from './agentWriters';
import { writeData, writeUi } from './appWriters';
import { writeAnalysis, writeJournal, writeMemory, writePaper, writeRisk } from './deskWriters';
import { objectFrom } from './patchFields';
import { writeInstructions, writePrompts, writeStrategies } from './promptWriters';
import { readDeskSettings, SETTINGS_SECTIONS, type SettingsSection } from './readSections';
import { Refused, type SettingsWriter } from './settingsChange';
import { whyTraderOnly } from './traderOnlySettings';

/** How a connected agent sees and changes August's settings, for any profile. `whyTraderOnly` says what stays with the trader. */

const WRITERS: Record<SettingsSection, SettingsWriter> = {
    analysis: writeAnalysis,
    risk: writeRisk,
    paper: writePaper,
    memory: writeMemory,
    journal: writeJournal,
    instructions: writeInstructions,
    prompts: writePrompts,
    strategies: writeStrategies,
    providers: writeProviders,
    roster: writeRoster,
    mcp: writeMcp,
    data: writeData,
    ui: writeUi,
};

const sectionNamed = (name: string): SettingsSection | undefined => SETTINGS_SECTIONS.find(section => section === name);

export const deskSettingsTools: DeskToolHandlers = {
    async desk_settings_read(call, context) {
        const refuse = (why: string) => rejectedResult(call, `desk_settings_read rejected: ${why}`);
        const { arguments: args } = call;
        const asked = asString(args.section, 'all').toLowerCase();
        const section = asked === 'all' ? asked : sectionNamed(asked);
        if (!section) return refuse(`unknown section "${asked}". Choose one of: all, ${SETTINGS_SECTIONS.join(', ')}.`);
        const target = await resolveExistingTargetProfile(args.profile, context.profileUsername);
        if (!target.ok) return refuse(target.error);
        const settings = await readDeskSettings(section, target.username, asString(args.prompt_id) || undefined);
        return { content: JSON.stringify({ ok: true, kind: 'desk_settings_read', ...settings }) };
    },

    async desk_settings_write(call, context) {
        const refuse = (why: string) => rejectedResult(call, `desk_settings_write rejected: ${why}`);
        if (context.untrustedSeen) return refuse('blocked on turns that read untrusted external content');
        if (!context.sessionId?.startsWith('agent:')) {
            return refuse('only an agent the trader connected may use it. August proposes a setting on its card instead');
        }
        const { arguments: args } = call;
        const asked = asString(args.section).toLowerCase();
        const action = asString(args.action, 'update').toLowerCase();
        const patch = objectFrom(args.patch ?? args.settings ?? args);
        const traderOnly = whyTraderOnly(asked, action, patch);
        if (traderOnly) return refuse(traderOnly);
        const target = await resolveExistingTargetProfile(args.profile, context.profileUsername);
        if (!target.ok) return refuse(target.error);
        const section = sectionNamed(asked);
        if (!section) return refuse(`unknown section "${asked}". Valid: ${SETTINGS_SECTIONS.join(', ')}.`);

        const confirmed = patch.confirm === true || args.confirm === true;
        try {
            const answer = await WRITERS[section]({ action, patch, user: target.username, confirmed });
            return { content: JSON.stringify({ ok: true, updated: section, ...answer }) };
        } catch (error) {
            if (error instanceof Refused) return refuse(error.message);
            throw error;
        }
    },
};
