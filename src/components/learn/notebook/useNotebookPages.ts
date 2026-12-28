import { useCallback, useState } from 'react';
import type { MemoryFile, MemoryFolder } from '../../../types';
import { deleteMemoryFile, updateMemoryFile } from '../../../services/learning/notebook/notebookFiles';
import { isSkillFile } from '../../../services/learning/skills/skillFiles';
import { useToastActions } from '../../shared/Toast';
import { errorText } from './notebookRows';
import type { Confirm, NotebookStore } from './useNotebookStore';

export interface NotebookPages {
    selectedFolder: MemoryFolder | null;
    selectedFile: MemoryFile | null;
    selectedFolderId: string | null;
    setSelectedFolderId: (id: string | null) => void;
    showSuggestions: boolean;
    openSuggestions: () => void;
    closeSuggestions: () => void;
    /** Shows a file as formatted text. Unsaved text of the file before it is gone: `switchFile` asks first. */
    openFile: (file: MemoryFile) => void;
    switchFile: (file: MemoryFile) => Promise<void>;
    goBackToList: () => Promise<void>;
    /** Back one page: from a file to its folder, from a folder to all folders. */
    goBackToFolders: () => Promise<void>;
    /** The text in the editor, which is only stored by `save`. */
    draft: string;
    editDraft: (text: string) => void;
    isDirty: boolean;
    isPreview: boolean;
    togglePreview: () => void;
    save: () => Promise<void>;
    toggleEnabled: (file: MemoryFile) => Promise<void>;
    deleteFile: (file: MemoryFile) => Promise<void>;
}

/** Which page of the notebook is open, and the editor of the open file. */
export const useNotebookPages = ({ folders, files, refresh }: NotebookStore, activeUser: string, confirm: Confirm): NotebookPages => {
    const toast = useToastActions();
    const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
    const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
    const [showSuggestions, setShowSuggestions] = useState(false);
    const [draft, setDraft] = useState('');
    const [isDirty, setIsDirty] = useState(false);
    const [isPreview, setIsPreview] = useState(false);

    const selectedFile = selectedFileId ? files.find(f => f.id === selectedFileId) ?? null : null;
    const selectedFolder = selectedFolderId ? folders.find(f => f.id === selectedFolderId) ?? null : null;

    const openFile = useCallback((file: MemoryFile) => {
        setSelectedFileId(file.id);
        setDraft(file.content);
        setIsDirty(false);
        setIsPreview(true);
    }, []);

    const confirmDiscard = useCallback((leaving: string): Promise<boolean> => confirm({
        title: 'Discard unsaved changes?',
        message: `You have unsaved edits to "${selectedFile?.name}". They will be lost if you ${leaving}.`,
        confirmLabel: 'Discard',
        destructive: true,
    }), [selectedFile, confirm]);

    const switchFile = useCallback(async (file: MemoryFile) => {
        if (isDirty && !await confirmDiscard('switch files')) return;
        openFile(file);
    }, [isDirty, confirmDiscard, openFile]);

    const goBackToList = useCallback(async () => {
        if (isDirty && !await confirmDiscard('go back')) return;
        setSelectedFileId(null);
        setIsDirty(false);
    }, [isDirty, confirmDiscard]);

    const goBackToFolders = useCallback(async () => {
        if (selectedFileId) {
            await goBackToList();
            return;
        }
        setSelectedFolderId(null);
    }, [selectedFileId, goBackToList]);

    const save = useCallback(async () => {
        if (!selectedFile) return;
        try {
            await updateMemoryFile(selectedFile.id, { content: draft }, activeUser);
            setIsDirty(false);
            refresh();
            // Don't promise that a model will read it: a skill still needs approval, and other files are only read
            // when they are relevant.
            toast.success('Saved', `"${selectedFile.name}" was saved to the notebook.`);
        } catch (e) {
            toast.error('Could not save', errorText(e));
        }
    }, [selectedFile, draft, activeUser, refresh, toast]);

    const toggleEnabled = useCallback(async (file: MemoryFile) => {
        try {
            const enabling = !file.enabled;
            const patch: Partial<MemoryFile> = { enabled: enabling };
            await updateMemoryFile(file.id, patch, activeUser);
            refresh();
            toast.success(enabling ? 'Enabled' : 'Disabled',
                !enabling
                    ? `"${file.name}" is no longer offered to the models.`
                    : isSkillFile(file)
                        ? `"${file.name}" is enabled - the models can use it when its description matches.`
                        : `"${file.name}" is enabled - the models can read it when it is relevant.`);
        } catch (e) {
            toast.error('Could not toggle file', errorText(e));
        }
    }, [activeUser, refresh, toast]);

    const deleteFile = useCallback(async (file: MemoryFile) => {
        const ok = await confirm({
            title: `Delete "${file.name}"?`,
            message: file.autoManaged
                ? 'This file is auto-maintained by the app and will be regenerated on the next sync.'
                : 'This file will be permanently removed from the notebook.',
            confirmLabel: 'Delete',
            destructive: true,
        });
        if (!ok) return;
        try {
            await deleteMemoryFile(file.id, activeUser);
            if (selectedFileId === file.id) setSelectedFileId(null);
            refresh();
            toast.success('File deleted', `"${file.name}" was removed.`);
        } catch (e) {
            toast.error('Could not delete file', errorText(e));
        }
    }, [selectedFileId, activeUser, refresh, toast, confirm]);

    return {
        selectedFolder,
        selectedFile,
        selectedFolderId,
        setSelectedFolderId,
        showSuggestions,
        openSuggestions: () => {
            setShowSuggestions(true);
            setSelectedFolderId(null);
            setSelectedFileId(null);
        },
        closeSuggestions: () => setShowSuggestions(false),
        openFile,
        switchFile,
        goBackToList,
        goBackToFolders,
        draft,
        editDraft: text => { setDraft(text); setIsDirty(true); },
        isDirty,
        isPreview,
        togglePreview: () => setIsPreview(v => !v),
        save,
        toggleEnabled,
        deleteFile,
    };
};
