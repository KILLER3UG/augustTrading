import { getActiveUsername } from '../../../../utils/activeUser';
import {
    ensureAgentProfile, listProfilesWithSummary, resolveExistingProfileName, setupAgentProfile,
} from '../../../infrastructure/profileDirectory';
import { asString } from '../internal';
import { rejectedResult } from '../toolResults';
import type { DeskToolCall, DeskToolContext, DeskToolHandlers, DeskToolResult } from '../types';

/**
 * Tools for trader profiles. Only an outside agent can switch its conversation to another profile (`boundProfile`). In
 * the app itself, a turn always uses the profile that is open.
 */

/** Outside agents have conversation ids that start with `agent:`. */
const isOutsideAgent = (context: DeskToolContext): boolean =>
    typeof context.sessionId === 'string' && context.sessionId.startsWith('agent:');

const bindsSession = (call: DeskToolCall, context: DeskToolContext): boolean =>
    isOutsideAgent(context) && call.arguments.bind_session !== false;

const done = (call: DeskToolCall, body: object, boundProfile?: string): DeskToolResult => ({
    toolCallId: call.id,
    name: call.name,
    ok: true,
    content: JSON.stringify(body),
    ...(boundProfile ? { boundProfile } : {}),
});

const textOf = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const listOf = (value: unknown): string[] | undefined => Array.isArray(value) ? value.map(String) : undefined;

export const profileTools: DeskToolHandlers = {
    async profile_list(_call, context) {
        const summary = await listProfilesWithSummary();
        return {
            content: JSON.stringify({
                ok: true,
                kind: 'profile_list',
                sessionProfile: context.profileUsername ?? summary.activeProfile,
                ...summary,
            }),
        };
    },

    async profile_create(call, context) {
        const sessionBound = bindsSession(call, context);
        const res = await ensureAgentProfile(asString(call.arguments.name), {
            enablePaper: call.arguments.enable_paper !== false,
            configuredBy: context.sessionId ?? 'agent',
        });
        if (!res.ok) return rejectedResult(call, `profile_create rejected: ${res.error}`);
        const outcome = res.created
            ? `Created isolated profile "${res.username}" (paper broker ${res.paperEnabled ? 'enabled' : 'disabled'}).`
            : `Profile "${res.username}" already exists — left untouched.`;
        return done(call, {
            ok: true,
            kind: 'profile_create',
            profile: res.username,
            created: res.created,
            paperEnabled: res.paperEnabled,
            sessionBound,
            note: `${outcome}${sessionBound ? ' Session is now bound to this profile.' : ''}`,
        }, sessionBound ? res.username : undefined);
    },

    async profile_setup(call, context) {
        // A web page could try to write the profile's instructions.
        if (context.untrustedSeen) {
            return rejectedResult(call, 'profile_setup rejected: blocked on turns that read untrusted external content');
        }
        const args = call.arguments;
        const sessionBound = bindsSession(call, context);
        const res = await setupAgentProfile({
            name: asString(args.name),
            bio: textOf(args.bio),
            tradingStyle: textOf(args.trading_style),
            instructions: textOf(args.instructions),
            frameworks: listOf(args.frameworks),
            preferredPairs: listOf(args.preferred_pairs),
            preferredTimeframes: listOf(args.preferred_timeframes),
            enablePaper: args.enable_paper !== false,
            configuredBy: context.sessionId ?? 'agent',
        });
        if (!res.ok) return rejectedResult(call, `profile_setup rejected: ${res.error}`);
        return done(call, {
            ok: true,
            kind: 'profile_setup',
            profile: res.username,
            created: res.created,
            paperEnabled: res.paperEnabled,
            agentProfile: res.agentProfile,
            instructionsSaved: res.instructionsSaved,
            memorySeeded: res.memorySeeded,
            sessionBound,
            note: `${res.created ? 'Created and configured' : 'Updated'} profile "${res.username}" (paper equity/caps/history untouched).${sessionBound ? ' This session is now bound to it — paper, signal, and memory tools will default to this profile automatically.' : ''}`,
        }, sessionBound ? res.username : undefined);
    },

    /** Without a name, this only says which profile is in use. */
    async profile_use(call, context) {
        const requested = asString(call.arguments.name).trim();
        const active = getActiveUsername() || 'default';
        if (!requested) {
            return {
                content: JSON.stringify({
                    ok: true,
                    kind: 'profile_use',
                    boundProfile: context.profileUsername ?? null,
                    effectiveProfile: context.profileUsername ?? active,
                    activeUiProfile: active,
                }),
            };
        }
        const match = await resolveExistingProfileName(requested);
        if (!match) {
            return rejectedResult(call, `profile_use rejected: profile "${requested}" does not exist — call profile_setup({"name":"${requested}"}) first`);
        }
        if (!isOutsideAgent(context)) {
            return {
                content: JSON.stringify({
                    ok: true,
                    kind: 'profile_use',
                    boundProfile: null,
                    sessionBound: false,
                    activeUiProfile: active,
                    note: `profile_use binds external MCP/CLI agent sessions; in-app turns stay on the active UI profile "${active}". Pass profile:"${match}" directly on individual tools to inspect "${match}".`,
                }),
            };
        }
        return done(call, {
            ok: true,
            kind: 'profile_use',
            boundProfile: match,
            sessionBound: true,
            activeUiProfile: active,
            note: `Session bound to profile "${match}". Subsequent paper, signal, and memory calls default to "${match}" (you can still pass profile:"<other>" or scope:"global").`,
        }, match);
    },
};
