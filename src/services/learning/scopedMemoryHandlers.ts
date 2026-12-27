/**
 * scopedMemoryHandlers — handles `scope: "global" | "all"` and cross-profile
 * `profile: "<other>"` calls for `memory_read`, `read_memory`, `memory_add`,
 * `remember`, `memory_update`, `memory_delete`, and `forget`.
 *
 * Enforces the same provenance, quote, untrusted-turn, profile validation, and
 * per-profile `isMemoryWriteAllowed` guards as the active-profile handler.
 */

import type { DeskToolBody, DeskToolCall, DeskToolContext, DeskToolResult } from '../analysis/deskTools/types';
import { rejectedResult } from '../analysis/deskTools/toolResults';
import { seatAllows } from '../analysis/deskTools/seatGrant';
import { asString } from '../analysis/deskTools/internal';
import { getActiveUsername } from '../../utils/activeUser';
import { untrustedFactIsProvable, verifyMemoryProvenance } from '../../utils/memoryWriteFilters';
import { normalizeProfileName, resolveExistingProfileName } from '../infrastructure/profileDirectory';
import { isMemoryWriteAllowed } from './memorySwitch';
import { normalizeKind, normalizeSubject } from './facts/fact';
import {
    addScopedMemory,
    deleteScopedMemory,
    formatScopedMemoryRead,
    resolveMemoryTarget,
    updateScopedMemory,
} from './scopedMemory';

const validateTargetProfile = async (
    target: { scope: 'profile' | 'global' | 'all'; profile: string },
    forWrite: boolean,
): Promise<{ ok: true; canonicalProfile: string } | { ok: false; error: string }> => {
    const active = getActiveUsername() || 'default';
    if (target.scope === 'global') return { ok: true, canonicalProfile: active };
    if (target.profile.toLowerCase() === active.toLowerCase()) {
        if (forWrite && !(await isMemoryWriteAllowed(active))) {
            return { ok: false, error: `memory writes are turned off for profile "${active}"` };
        }
        return { ok: true, canonicalProfile: active };
    }
    const norm = normalizeProfileName(target.profile);
    if (!norm.ok) return norm;
    const match = await resolveExistingProfileName(norm.name);
    if (!match) {
        return { ok: false, error: `profile "${norm.name}" does not exist — call profile_setup({"name":"${norm.name}"}) first` };
    }
    if (forWrite && !(await isMemoryWriteAllowed(match))) {
        return { ok: false, error: `memory writes are turned off for profile "${match}"` };
    }
    return { ok: true, canonicalProfile: match };
};

export async function maybeRunScopedMemoryTool(
    call: DeskToolCall,
    context: DeskToolContext,
): Promise<DeskToolResult | DeskToolBody | null> {
    const target = resolveMemoryTarget(call.arguments.scope, call.arguments.profile, context.profileUsername);
    const isWriteTool = call.name === 'remember' || call.name === 'memory_add' || call.name === 'memory_update' || call.name === 'memory_delete' || call.name === 'forget';
    if (!target.useScopedStore) {
        if (isWriteTool && !(await isMemoryWriteAllowed(target.profile))) {
            return rejectedResult(call, `${call.name} rejected: memory writes are turned off for profile "${target.profile}"`);
        }
        return null;
    }

    switch (call.name) {
        case 'memory_read':
        case 'read_memory': {
            const check = await validateTargetProfile(target, false);
            if (!check.ok) return rejectedResult(call, `${call.name} rejected: ${check.error}`);
            const raw = call.arguments.slugs;
            const slugs: string[] = Array.isArray(raw) ? raw.map(String) : (raw ? [String(raw)] : []);
            const query = asString(call.arguments.query).trim();
            const section = asString(call.arguments.section).trim();
            const kind = normalizeKind(asString(call.arguments.kind).trim()) ?? undefined;
            const limit = Number.isFinite(Number(call.arguments.limit)) ? Number(call.arguments.limit) : undefined;
            const content = await formatScopedMemoryRead({
                scope: target.scope,
                profile: check.canonicalProfile,
                query: query || undefined,
                section: section || undefined,
                kind,
                slugs,
                limit,
                includeBody: call.arguments.include_body === true,
                unattended: !seatAllows(context.allowedTools, 'remember'),
            });
            return { content, pagingTail: '' };
        }
        case 'remember':
        case 'memory_add': {
            if (target.scope === 'all') {
                return rejectedResult(call, `${call.name} rejected: scope must be "profile" or "global" for writes`);
            }
            const check = await validateTargetProfile(target, true);
            if (!check.ok) return rejectedResult(call, `${call.name} rejected: ${check.error}`);
            const canonical = check.canonicalProfile;
            if (target.scope === 'profile' && canonical === (getActiveUsername() || 'default')) return null;
            const kind = normalizeKind(call.arguments.kind);
            if (!kind) return rejectedResult(call, `${call.name} rejected: kind must be user | feedback | project | reference`);
            const description = asString(call.arguments.description);
            const body = asString(call.arguments.body);
            if (!description || !body) return rejectedResult(call, `${call.name} rejected: description and body are both required`);
            const requestedTag = asString(call.arguments.tag).toLowerCase();
            if (requestedTag && requestedTag !== 'stated') {
                return rejectedResult(call, `${call.name} rejected: chat agents may only write tag "stated", not "${requestedTag}"`);
            }
            const quote = asString(call.arguments.quote).trim();
            if (quote) {
                const prov = verifyMemoryProvenance(quote, context.lastUserMessage);
                if (!prov.ok) return rejectedResult(call, `${call.name} rejected: ${prov.reason}`);
            }
            if (context.untrustedSeen) {
                const provable = untrustedFactIsProvable(description, context.lastUserMessage);
                if (!provable.ok) return rejectedResult(call, `${call.name} rejected: ${provable.reason}`);
            }
            const aliases = Array.isArray(call.arguments.aliases) ? call.arguments.aliases.map(String).slice(0, 8) : undefined;
            const res = await addScopedMemory({ scope: target.scope, profile: canonical }, {
                slug: asString(call.arguments.slug) || undefined,
                title: asString(call.arguments.title) || asString(call.arguments.name) || undefined,
                kind,
                description,
                body,
                aliases,
                subject: normalizeSubject(call.arguments.subject) ?? undefined,
                section: asString(call.arguments.section) || undefined,
                ifVersion: typeof call.arguments.if_version === 'number' ? call.arguments.if_version : undefined,
                sourceSession: context.sessionId ?? undefined,
                sourceTurnId: call.id,
            });
            if (!res.ok) {
                if (res.conflict) {
                    return {
                        content: JSON.stringify({
                            saved: false, conflict: true, scope: target.scope,
                            profile: target.scope === 'global' ? 'global' : canonical,
                            slug: res.conflict.slug, if_version: res.conflict.version ?? 1,
                            current_description: res.conflict.description, current_body: res.conflict.body,
                        }),
                        pagingTail: '',
                    };
                }
                return rejectedResult(call, `${call.name} rejected: ${res.error}`);
            }
            return {
                content: JSON.stringify({
                    saved: true, scope: target.scope,
                    profile: target.scope === 'global' ? 'global' : canonical,
                    slug: res.entry.slug, kind: res.entry.kind, created: res.created, version: res.entry.version ?? 1,
                    note: target.scope === 'global'
                        ? 'Saved to global memory (shared across all profiles).'
                        : `Saved to profile "${canonical}" memory.`,
                }),
                pagingTail: '',
            };
        }
        case 'memory_update': {
            if (target.scope === 'all') {
                return rejectedResult(call, 'memory_update rejected: scope must be "profile" or "global"');
            }
            const check = await validateTargetProfile(target, true);
            if (!check.ok) return rejectedResult(call, `memory_update rejected: ${check.error}`);
            const canonical = check.canonicalProfile;
            if (target.scope === 'profile' && canonical === (getActiveUsername() || 'default')) return null;
            const slug = asString(call.arguments.slug).trim();
            const modeRaw = asString(call.arguments.mode).trim();
            const mode = (['replace', 'append', 'patch'] as const).find(m => m === modeRaw);
            const ifVersion = call.arguments.if_version;
            if (!slug || !mode || typeof ifVersion !== 'number') {
                return rejectedResult(call, 'memory_update rejected: slug, mode (replace|append|patch), and numeric if_version are required.');
            }
            if (context.untrustedSeen) {
                const candidate = [
                    asString(call.arguments.description),
                    asString(call.arguments.body),
                    asString(call.arguments.new_str),
                ].filter(s => s.length > 0).join(' ').trim();
                if (candidate) {
                    const provable = untrustedFactIsProvable(candidate, context.lastUserMessage);
                    if (!provable.ok) return rejectedResult(call, `memory_update rejected: ${provable.reason}`);
                }
            }
            const aliases = Array.isArray(call.arguments.aliases) ? call.arguments.aliases.map(String).slice(0, 8) : undefined;
            const res = await updateScopedMemory({ scope: target.scope, profile: canonical }, {
                slug, mode, ifVersion,
                body: asString(call.arguments.body) || undefined,
                oldStr: asString(call.arguments.old_str) || undefined,
                newStr: typeof call.arguments.new_str === 'string' ? call.arguments.new_str : undefined,
                title: asString(call.arguments.title) || undefined,
                description: asString(call.arguments.description) || undefined,
                aliases, section: asString(call.arguments.section) || undefined,
            });
            if (!res.ok) {
                if (res.current) {
                    return {
                        content: JSON.stringify({
                            saved: false, conflict: /version conflict/.test(res.error), scope: target.scope,
                            profile: target.scope === 'global' ? 'global' : canonical,
                            slug: res.current.slug, if_version: res.current.version ?? 1,
                            current_description: res.current.description, current_body: res.current.body, note: res.error,
                        }),
                        pagingTail: '',
                    };
                }
                return rejectedResult(call, `memory_update rejected: ${res.error}`);
            }
            return {
                content: JSON.stringify({
                    saved: true, scope: target.scope,
                    profile: target.scope === 'global' ? 'global' : canonical,
                    slug: res.entry.slug, mode: res.mode, version: res.entry.version ?? 1,
                }),
                pagingTail: '',
            };
        }
        case 'forget':
        case 'memory_delete': {
            if (target.scope === 'all') {
                return rejectedResult(call, `${call.name} rejected: scope must be "profile" or "global"`);
            }
            const check = await validateTargetProfile(target, true);
            if (!check.ok) return rejectedResult(call, `${call.name} rejected: ${check.error}`);
            const canonical = check.canonicalProfile;
            if (target.scope === 'profile' && canonical === (getActiveUsername() || 'default')) return null;
            const slug = asString(call.arguments.slug).trim();
            if (!slug) return rejectedResult(call, `${call.name} rejected: slug is required`);
            const res = await deleteScopedMemory(
                { scope: target.scope, profile: canonical },
                slug,
                { lastUserMessage: context.lastUserMessage },
            );
            if (!res.ok) return rejectedResult(call, `${call.name} rejected: ${res.error}`);
            return {
                content: JSON.stringify({
                    removed: true, scope: target.scope,
                    profile: target.scope === 'global' ? 'global' : canonical,
                    slug: res.slug,
                }),
                pagingTail: '',
            };
        }
        default:
            return null;
    }
}
