/**
 * A goal is a longer task: what to reach, the next step, what goes in and out, when to come back to it, and which tools
 * it may use. Stored in the notebook (goals/<slug>.json). Every change keeps the version before in `history`, so that
 * it can be undone.
 */

import { z } from 'zod';

const GOAL_STATUSES = ['active', 'paused', 'done'] as const;
const GOAL_REF_KINDS = ['notebook', 'skill', 'strategy', 'memory', 'watch', 'symbol', 'bot', 'url'] as const;

const GoalStatusSchema = z.enum(GOAL_STATUSES);

const GoalRefSchema = z.object({
    kind: z.enum(GOAL_REF_KINDS),
    ref: z.string().trim().min(1).max(200),
    note: z.string().trim().max(200).optional(),
});

const GoalTriggerSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('message'),
        /** Lowercased phrases; a turn whose text contains one surfaces this goal. */
        match: z.array(z.string().trim().min(1).max(80)).min(1).max(8),
    }),
    z.object({
        kind: z.literal('price'),
        /** An existing watch_price/wake_me watch id; the goal rides its signal. */
        watchId: z.string().trim().min(1).max(80),
    }),
    z.object({
        kind: z.literal('session'),
        when: z.literal('start'),
    }),
]);

const GoalPolicySchema = z.object({
    /** Can only take tools away. Empty means the usual tools, not all of them. */
    allowedTools: z.array(z.string().trim().min(1).max(80)).max(60).optional(),
});

/** The previous snapshot kept on every edit. No nested history, so a goal file
 *  cannot grow by recursion. */
export const GoalSnapshotSchema = z.object({
    schemaVersion: z.number().int().default(1),
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,59}$/),
    title: z.string().trim().min(1).max(120),
    status: GoalStatusSchema.default('active'),
    focused: z.boolean().default(false),
    objective: z.string().trim().min(1).max(2_000),
    next: z.string().trim().max(500).optional(),
    inputs: z.array(GoalRefSchema).max(20).default([]),
    outputs: z.array(GoalRefSchema).max(20).default([]),
    triggers: z.array(GoalTriggerSchema).max(10).default([]),
    policy: GoalPolicySchema.default({}),
    botId: z.string().trim().max(80).optional(),
    strategy: z.string().trim().max(80).optional(),
    source: z.enum(['human', 'model']).default('model'),
    version: z.number().int().min(1).default(1),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
});

const GoalHistoryEntrySchema = z.object({
    at: z.string().min(1),
    by: z.enum(['model', 'human', 'system']),
    summary: z.string().trim().min(1).max(300),
    version: z.number().int().min(1),
    previous: GoalSnapshotSchema,
});

export const GoalSchema = GoalSnapshotSchema.extend({
    history: z.array(GoalHistoryEntrySchema).max(20).default([]),
});

export type GoalStatus = z.infer<typeof GoalStatusSchema>;
export type GoalRef = z.infer<typeof GoalRefSchema>;
export type GoalTrigger = z.infer<typeof GoalTriggerSchema>;
export type GoalPolicy = z.infer<typeof GoalPolicySchema>;
export type GoalSnapshot = z.infer<typeof GoalSnapshotSchema>;
export type GoalHistoryEntry = z.infer<typeof GoalHistoryEntrySchema>;
export type Goal = z.infer<typeof GoalSchema>;

/** What the model may create. Slug is derived when omitted. */
export const GoalCreateSchema = z.object({
    title: z.string().trim().min(1).max(120),
    objective: z.string().trim().min(1).max(2_000),
    status: GoalStatusSchema.default('active'),
    next: z.string().trim().max(500).optional(),
    inputs: z.array(GoalRefSchema).max(20).default([]),
    outputs: z.array(GoalRefSchema).max(20).default([]),
    triggers: z.array(GoalTriggerSchema).max(10).default([]),
    policy: GoalPolicySchema.default({}),
    botId: z.string().trim().max(80).optional(),
    strategy: z.string().trim().max(80).optional(),
    focused: z.boolean().default(false),
});

/** A patch never contains `history`, `version`, timestamps or `source`; those
 *  are the store's, not the caller's. */
export const GoalPatchSchema = GoalCreateSchema.partial().omit({ focused: true }).extend({
    focused: z.boolean().optional(),
});

/** What a caller must give. The rest gets its default in `createGoal`. */
export type GoalCreateInput = z.input<typeof GoalCreateSchema>;
export type GoalPatch = z.infer<typeof GoalPatchSchema>;
