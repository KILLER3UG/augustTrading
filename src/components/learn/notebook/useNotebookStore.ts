import { useCallback, useEffect, useState } from 'react';
import type { MemoryFile, MemoryFolder } from '../../../types';
import { listNotebookCorruptSidecars, type NotebookCorruptSidecar } from '../../../services/learning/notebook/corruptCopies';
import { initMemoryFiles, restoreNotebookFromCorruptSidecar } from '../../../services/learning/notebook/loadNotebook';
import { getMemoryFilesStats } from '../../../services/learning/notebook/notebookFiles';
import { getMemoryFiles } from '../../../services/learning/notebook/notebookState';
import { subscribeMemoryFilesChanged } from '../../../services/learning/notebook/saveNotebook';
import type { useConfirmDialog } from '../../shared/ConfirmDialog';
import { useToastActions } from '../../shared/Toast';

export type Confirm = ReturnType<typeof useConfirmDialog>['confirm'];

export interface NotebookStore {
    folders: MemoryFolder[];
    files: MemoryFile[];
    stats: { enabledCount: number; charCount: number };
    /** Reads the notebook in memory again; call it after every change. */
    refresh: () => void;
    /** Copies the loader set aside because it could not read them. */
    corruptSidecars: NotebookCorruptSidecar[];
    restoreSidecar: (sidecar: NotebookCorruptSidecar) => Promise<void>;
}

/** The notebook of one trader as it is stored, kept up to date while the page is open. */
export const useNotebookStore = (activeUser: string, confirm: Confirm): NotebookStore => {
    const toast = useToastActions();
    const [folders, setFolders] = useState<MemoryFolder[]>([]);
    const [files, setFiles] = useState<MemoryFile[]>([]);
    const [stats, setStats] = useState({ enabledCount: 0, charCount: 0 });
    const [corruptSidecars, setCorruptSidecars] = useState<NotebookCorruptSidecar[]>([]);

    const refresh = useCallback(() => {
        const { folders, files } = getMemoryFiles();
        setFolders(folders);
        setFiles(files);
        setStats(getMemoryFilesStats());
    }, []);

    useEffect(() => {
        let cancelled = false;
        initMemoryFiles(activeUser).then(() => {
            if (cancelled) return;
            refresh();
        });
        return () => { cancelled = true; };
    }, [activeUser, refresh]);

    useEffect(() => subscribeMemoryFilesChanged(() => refresh()), [refresh]);

    useEffect(() => {
        let cancelled = false;
        void listNotebookCorruptSidecars(activeUser).then(rows => {
            if (!cancelled) setCorruptSidecars(rows);
        });
        return () => { cancelled = true; };
    }, [activeUser, refresh]);

    const restoreSidecar = useCallback(async (sidecar: NotebookCorruptSidecar) => {
        const ok = await confirm({
            title: 'Restore this preserved notebook?',
            message: `This replaces the live notebook with the copy preserved ${sidecar.capturedAt ? new Date(sidecar.capturedAt).toLocaleString() : 'earlier'}. The current notebook is kept until your next write.`,
            confirmLabel: 'Restore copy',
            destructive: true,
        });
        if (!ok) return;
        const restored = await restoreNotebookFromCorruptSidecar(activeUser, sidecar.key);
        if (restored) {
            refresh();
            setCorruptSidecars(await listNotebookCorruptSidecars(activeUser));
            toast.success('Notebook restored', 'The preserved copy is live again.');
        } else {
            toast.error('Could not restore', 'That preserved copy is not a readable notebook.');
        }
    }, [activeUser, confirm, refresh, toast]);

    return { folders, files, stats, refresh, corruptSidecars, restoreSidecar };
};
