/** Reads and saves the trade plans in the notebook's "strategies" folder. */
import { getActiveUsername } from '../../../utils/activeUser';
import { ensureHarnessFoldersUnlocked } from '../notebook/loadNotebook';
import { createMemoryFileUnlocked, updateMemoryFileUnlocked } from '../notebook/notebookFiles';
import { getMemoryFiles } from '../notebook/notebookState';
import { withNotebookWriteLock } from '../notebook/saveNotebook';
import { parseStrategyMarkdown, serializeStrategy, strategySlug, type StrategyMeta, type StrategyStatus } from './strategyPlan';

const STRATEGY_FOLDER = 'strategies';

const strategyFolder = (): { id: string } | undefined =>
    getMemoryFiles().folders.find(f => f.name === STRATEGY_FOLDER);

const strategyFile = (slug: string): { id: string; content: string } | undefined => {
    const folder = strategyFolder();
    return folder && getMemoryFiles().files.find(f => f.folderId === folder.id && f.name === `${slug}.md`);
};

/** Files in the folder that are not a plan are left out. */
export const listStrategies = (): StrategyMeta[] => {
    const folder = strategyFolder();
    if (!folder) return [];
    return getMemoryFiles().files
        .filter(f => f.folderId === folder.id && f.name.endsWith('.md'))
        .map(f => parseStrategyMarkdown(f.content))
        .filter((m): m is StrategyMeta => m !== null);
};

export const getStrategy = (slug: string): StrategyMeta | null => {
    const file = strategyFile(slug);
    return file ? parseStrategyMarkdown(file.content) : null;
};

/** A plan as the model hands it over. */
interface StrategyProposal {
    name: string;
    description?: string;
    entry: string;
    invalidation: string;
    stop?: string;
    target?: string;
    sizing?: string;
    conditions?: string[];
    coin?: string;
    direction?: string;
    family?: string;
    timeframe?: string;
}

/** Empty when the plan can be saved. */
const strategyProposalError = (p: StrategyProposal): string => {
    if (!p.name || p.name.trim().length < 2) return 'name is required';
    if (!p.entry || p.entry.trim().length < 3) return 'entry is required — a strategy must say how to get in';
    // Without it, no result could ever show that the plan was wrong.
    if (!p.invalidation || p.invalidation.trim().length < 3) {
        return 'invalidation is required — a strategy must say what would make it wrong';
    }
    return '';
};

/** Null when the notebook has no folder for plans. */
const writeStrategyUnlocked = async (
    proposal: StrategyProposal,
    username: string,
): Promise<{ slug: string; created: boolean } | null> => {
    await ensureHarnessFoldersUnlocked(username);
    const folder = strategyFolder();
    if (!folder) return null;
    const slug = strategySlug(proposal.name);
    const existing = strategyFile(slug);
    const meta: StrategyMeta = {
        status: 'draft',
        name: proposal.name.trim(),
        description: proposal.description?.trim() || undefined,
        entry: proposal.entry.trim(),
        invalidation: proposal.invalidation.trim(),
        stop: proposal.stop?.trim() || undefined,
        target: proposal.target?.trim() || undefined,
        sizing: proposal.sizing?.trim() || undefined,
        conditions: proposal.conditions?.map(c => c.trim()).filter(Boolean).slice(0, 8),
        coin: proposal.coin?.trim() || undefined,
        direction: proposal.direction?.trim() || undefined,
        family: proposal.family?.trim() || undefined,
        timeframe: proposal.timeframe?.trim() || undefined,
        createdAt: new Date().toISOString(),
        modifiedAt: new Date().toISOString(),
    };
    if (existing) {
        // The same name again changes the plan, and keeps its status and its record.
        const prior = parseStrategyMarkdown(existing.content);
        meta.status = prior?.status ?? 'draft';
        meta.createdAt = prior?.createdAt ?? meta.createdAt;
        meta.wins = prior?.wins;
        meta.losses = prior?.losses;
        await updateMemoryFileUnlocked(existing.id, { content: serializeStrategy(meta) }, username);
        return { slug, created: false };
    }
    await createMemoryFileUnlocked(folder.id, `${slug}.md`, serializeStrategy(meta), username, true);
    return { slug, created: true };
};

/** Saves a new plan as a draft, or changes the one with the same name. */
export const proposeStrategy = async (
    proposal: StrategyProposal,
    username = getActiveUsername(),
): Promise<{ ok: true; slug: string; created: boolean } | { ok: false; error: string }> => {
    const error = strategyProposalError(proposal);
    if (error) return { ok: false, error };
    try {
        const saved = await withNotebookWriteLock(() => writeStrategyUnlocked(proposal, username));
        if (!saved) return { ok: false, error: 'the notebook has no strategies folder to write into' };
        return { ok: true, ...saved };
    } catch (e) {
        console.warn('[Strategy] Could not persist the proposed plan:', e);
        return { ok: false, error: 'could not write to the notebook' };
    }
};

/** A retired plan stays in the notebook with its record. */
export const setStrategyStatus = async (
    slug: string,
    status: StrategyStatus,
    username = getActiveUsername(),
): Promise<boolean> => {
    try {
        return await withNotebookWriteLock(async () => {
            const file = strategyFile(slug);
            const meta = file && parseStrategyMarkdown(file.content);
            if (!meta) return false;
            meta.status = status;
            meta.modifiedAt = new Date().toISOString();
            await updateMemoryFileUnlocked(file.id, { content: serializeStrategy(meta) }, username);
            return true;
        });
    } catch (e) {
        console.warn('[Strategy] Status change failed:', e);
        return false;
    }
};
