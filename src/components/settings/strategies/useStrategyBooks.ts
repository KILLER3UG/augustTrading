import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ProviderConfig } from '../../../types/provider';
import { activeModelPair } from '../../../services/infrastructure/ActiveModelConfig';
import { extractPdfText } from '../../../services/infrastructure/pdfTextExtractor';
import {
    deleteStrategyDoc,
    getStrategyDocs,
    initStrategyDocs,
    saveStrategyDoc,
    updateStrategyDoc,
    type StrategyDoc,
} from '../../../services/infrastructure/StrategyService';
import { ocrPdfPages } from '../../../services/learning/pdfOcrService';
import { summarizeStrategiesPdf } from '../../../services/learning/strategies/summarizeStrategyBook';
import { getFirstReadyProvider, isProviderReady } from '../../../utils/providerUtils';
import type { useConfirmDialog } from '../../shared/ConfirmDialog';
import { useToastActions } from '../../shared/Toast';

const uid = (): string => `strategy_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

/** The active model when its provider is ready, else the first provider that is. */
const summaryProviderOf = (configs: ProviderConfig[]): ReturnType<typeof getFirstReadyProvider> => {
    const pair = activeModelPair();
    if (pair) {
        const [providerId, ...rest] = pair.split('::');
        const modelId = rest.join('::');
        const match = configs.find(c => c.id === providerId && isProviderReady(c)
            && (!modelId || c.selectedModel === modelId || c.models.includes(modelId)));
        if (match) return modelId && match.selectedModel !== modelId ? { ...match, selectedModel: modelId } : match;
    }
    return getFirstReadyProvider(configs);
};

const isAbort = (error: unknown): boolean => {
    const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
    return name === 'AbortError' || code === 'ABORT_ERR';
};

interface StrategyBooksOptions {
    /** Every user has their own books. */
    username: string;
    providerConfigs: ProviderConfig[];
    /** Reads the pages that are only an image. */
    visionConfig: ProviderConfig | null;
    confirm: ReturnType<typeof useConfirmDialog>['confirm'];
}

/** The strategy books of a user, and everything Settings can do with them. */
export function useStrategyBooks({ username, providerConfigs, visionConfig, confirm }: StrategyBooksOptions) {
    const toast = useToastActions();
    const [docs, setDocs] = useState<StrategyDoc[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    /** What is being done with a book now. Null when nothing is. */
    const [progress, setProgress] = useState<string | null>(null);
    const [expandedId, setExpandedId] = useState<string | null>(null);
    // One per book, so that opening another book does not lose an edit that is not saved.
    const [drafts, setDrafts] = useState<Record<string, string>>({});
    const provider = useMemo(() => summaryProviderOf(providerConfigs), [providerConfigs]);
    const pageReader = visionConfig && isProviderReady(visionConfig) ? visionConfig : provider;

    useEffect(() => {
        let cancelled = false;
        setIsLoading(true);
        initStrategyDocs(username).then(() => {
            if (cancelled) return;
            setDocs(getStrategyDocs());
            setIsLoading(false);
        });
        return () => { cancelled = true; };
    }, [username]);

    const refresh = (): void => setDocs(getStrategyDocs());
    const setDraft = useCallback((id: string, text: string): void => setDrafts(prev => ({ ...prev, [id]: text })), []);

    /** Do it, and show `title` when it fails. */
    const attempt = async (title: string, action: () => Promise<void>, ignoreAbort = false): Promise<void> => {
        try {
            await action();
        } catch (e) {
            if (ignoreAbort && isAbort(e)) return;
            console.error(`[useStrategyBooks] ${title}:`, e);
            toast.error(title, e instanceof Error ? e.message : 'Unknown error');
        }
    };

    /** The text of the book and its page count, or null when it can't be read. */
    const readBook = async (file: File): Promise<{ text: string; pageCount: number } | null> => {
        const { text, pageCount, pagesNeedingOcr } = await extractPdfText(await file.arrayBuffer());
        let fullText = text;
        if (pagesNeedingOcr.length > 0) {
            if (!pageReader) {
                toast.warning('Scanned pages need a vision-capable model',
                    'This PDF has image-only pages, and the active model cannot read images. Switch the composer to a vision-capable model, then re-upload.');
                return null;
            }
            setProgress(`Reading ${pagesNeedingOcr.length} image-only page(s) with ${pageReader.name}…`);
            const pagesText = await ocrPdfPages(pagesNeedingOcr, pageReader, undefined,
                (done, total) => setProgress(`Reading image-only pages with ${pageReader.name} (${done}/${total})…`));
            fullText = `${text}\n${pagesText}`.trim();
        }
        if (fullText.length === 0) {
            toast.error('No text found', 'This PDF produced no readable text. Try re-uploading a text-based PDF.');
            return null;
        }
        return { text: fullText, pageCount };
    };

    const upload = async (file: File): Promise<void> => {
        if (!file.name.toLowerCase().endsWith('.pdf')) {
            toast.error('Not a PDF', 'Please choose a .pdf file to upload.');
            return;
        }
        if (!provider) {
            toast.warning('No AI provider ready', 'Configure and enable a provider (Settings → AI setup) before summarizing a book.');
            return;
        }
        setProgress(`Reading ${file.name}…`);
        await attempt('Could not process PDF', async () => {
            const book = await readBook(file);
            if (!book) return;
            setProgress(`Summarizing ${file.name} (${book.pageCount} pages, ${book.text.length.toLocaleString()} chars)…`);
            const summary = await summarizeStrategiesPdf(book.text, file.name, provider);
            const doc: StrategyDoc = {
                id: uid(),
                sourceName: file.name,
                pageCount: book.pageCount,
                charCount: book.text.length,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                summary,
                // For a new summary later.
                sourceText: book.text,
                enabled: true,
            };
            await saveStrategyDoc(doc, username);
            refresh();
            setExpandedId(doc.id);
            setDraft(doc.id, summary);
            toast.success('Strategies added', `"${file.name}" summarized — edit it below and enable the master switch.`);
        }, true);
        setProgress(null);
    };

    const saveEdit = (doc: StrategyDoc): Promise<void> => attempt('Could not save', async () => {
        await updateStrategyDoc(doc.id, { summary: drafts[doc.id] ?? doc.summary }, username);
        refresh();
        toast.success('Strategies saved', `Edits to "${doc.sourceName}" apply to the next analysis.`);
    });

    const toggleEnabled = (doc: StrategyDoc): Promise<void> => attempt('Could not update', async () => {
        await updateStrategyDoc(doc.id, { enabled: !doc.enabled }, username);
        refresh();
    });

    const resummarize = async (doc: StrategyDoc): Promise<void> => {
        if (!provider) {
            toast.warning('No AI provider ready', 'Configure and enable a provider before re-summarizing.');
            return;
        }
        setProgress(`Re-summarizing ${doc.sourceName}…`);
        await attempt('Re-summarize failed', async () => {
            // From the book, because a model that gets its own summary only repeats it. Old books have no text saved.
            const summary = await summarizeStrategiesPdf(doc.sourceText || doc.summary, doc.sourceName, provider);
            await updateStrategyDoc(doc.id, { summary }, username);
            refresh();
            setDraft(doc.id, summary);
            toast.success('Re-summarized', `"${doc.sourceName}" updated.`);
        });
        setProgress(null);
    };

    const remove = async (doc: StrategyDoc): Promise<void> => {
        const ok = await confirm({
            title: 'Delete this strategy book?',
            message: `"${doc.sourceName}" and its summary will be removed. Analyses will stop seeing these strategies.`,
            confirmLabel: 'Delete',
            destructive: true,
        });
        if (!ok) return;
        await attempt('Could not delete', async () => {
            await deleteStrategyDoc(doc.id, username);
            refresh();
            if (expandedId === doc.id) setExpandedId(null);
            setDrafts(({ [doc.id]: _gone, ...others }) => others);
            toast.success('Deleted', `"${doc.sourceName}" removed.`);
        });
    };

    return {
        docs, isLoading, progress, provider, expandedId, drafts,
        toggleOpen: (id: string) => setExpandedId(open => (open === id ? null : id)),
        setDraft, upload, saveEdit, toggleEnabled, resummarize, remove,
    };
}
