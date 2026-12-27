/**
 * One change a model made to August itself: a setting, a prompt or a skill. It has the value from before, so that it
 * can be undone, and who changed it and why. Stored in the notebook, one file each.
 */

import { z } from 'zod';

/**
 * What the trader allows. 'config': settings that change back by themselves. 'off': nothing. Older values count as
 * 'off'.
 */
export const SELF_MOD_MODES = ['off', 'config'] as const;

/** 'config' changes back after a while. 'shadow' only on older rows. */
const SELF_CHANGE_TIERS = ['config', 'shadow'] as const;

const SELF_CHANGE_STATUSES = ['active', 'shadow', 'promoted', 'reverted', 'rejected'] as const;

const SELF_CHANGE_ACTORS = ['agent', 'owner', 'system'] as const;

export const SelfChangeSchema = z.strictObject({
    schemaVersion: z.number().int().default(1),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,59}$/),
    tier: z.enum(SELF_CHANGE_TIERS),
    /** What the change targets, always namespaced: `knob:<key>`,
     *  `prompt:<registry id>`, `skill:<slug>`. */
    target: z.string().min(1).max(140),
    /** The value from before, '' when there was none. */
    before: z.string().max(12_000),
    /** The value the change applied (or would apply). */
    after: z.string().max(12_000),
    /** Why — the agent's own stated reason, kept verbatim for the audit. */
    reason: z.string().trim().min(1).max(600),
    status: z.enum(SELF_CHANGE_STATUSES),
    actor: z.enum(SELF_CHANGE_ACTORS).default('agent'),
    /** When the change ends by itself (only 'config'). */
    expiresAt: z.string().optional(),
    /** A mark for the prompts, to find the runs that used this text. */
    corpusVersion: z.string().max(40).optional(),
    /** What the evidence said when the row was settled, promoted or reverted. */
    evidence: z.string().max(1_000).optional(),
    version: z.number().int().min(1).default(1),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
});

export const SelfModModeSchema = z.enum(SELF_MOD_MODES);

export type SelfModMode = z.infer<typeof SelfModModeSchema>;
export type SelfChangeTier = z.infer<typeof SelfChangeSchema>['tier'];
export type SelfChangeStatus = z.infer<typeof SelfChangeSchema>['status'];
export type SelfChangeActor = z.infer<typeof SelfChangeSchema>['actor'];
export type SelfChange = z.infer<typeof SelfChangeSchema>;
