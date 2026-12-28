import { useCallback, useState } from 'react';
import { createMemoryFile, createMemoryFolder } from '../../../services/learning/notebook/notebookFiles';
import { useToastActions } from '../../shared/Toast';
import { errorText } from './notebookRows';
import type { NotebookPages } from './useNotebookPages';

/** One name field: closed, or open with the text typed so far. */
export interface NewItemField {
    isOpen: boolean;
    name: string;
    setName: (name: string) => void;
    toggle: () => void;
    cancel: () => void;
    create: () => Promise<void>;
}

/** The two name fields, for a new folder and for a new file. Opening one closes the other. */
export const useNewNotebookItem = (
    { selectedFolderId, setSelectedFolderId, openFile }: NotebookPages,
    activeUser: string,
    refresh: () => void,
): { newFolder: NewItemField; newFile: NewItemField; closeBoth: () => void } => {
    const toast = useToastActions();
    const [isCreatingFolder, setIsCreatingFolder] = useState(false);
    const [isCreatingFile, setIsCreatingFile] = useState(false);
    const [newFolderName, setNewFolderName] = useState('');
    const [newFileName, setNewFileName] = useState('');

    const handleCreateFolder = useCallback(async () => {
        const name = newFolderName.trim();
        if (!name) return;
        try {
            const folder = await createMemoryFolder(name, activeUser);
            refresh();
            setIsCreatingFolder(false);
            setNewFolderName('');
            setSelectedFolderId(folder.id);
            toast.success('Folder created', `"${folder.name}" is ready for files.`);
        } catch (e) {
            toast.error('Could not create folder', errorText(e));
        }
    }, [newFolderName, activeUser, refresh, toast]);

    const handleCreateFile = useCallback(async () => {
        const name = newFileName.trim();
        if (!name || !selectedFolderId) return;
        try {
            const content = `# ${name.replace(/\.md$/i, '')}\n\nWrite what the model should know about this topic — it reads this file on every analysis.\n`;
            const file = await createMemoryFile(selectedFolderId, name, content, activeUser);
            refresh();
            setIsCreatingFile(false);
            setNewFileName('');
            openFile(file);
            toast.success('File created', `"${file.name}" was added to the notebook.`);
        } catch (e) {
            toast.error('Could not create file', errorText(e));
        }
    }, [newFileName, selectedFolderId, activeUser, refresh, toast, openFile]);

    return {
        newFolder: {
            isOpen: isCreatingFolder,
            name: newFolderName,
            setName: setNewFolderName,
            toggle: () => { setIsCreatingFolder(v => !v); setIsCreatingFile(false); },
            cancel: () => { setIsCreatingFolder(false); setNewFolderName(''); },
            create: handleCreateFolder,
        },
        newFile: {
            isOpen: isCreatingFile,
            name: newFileName,
            setName: setNewFileName,
            toggle: () => { setIsCreatingFile(v => !v); setIsCreatingFolder(false); },
            cancel: () => { setIsCreatingFile(false); setNewFileName(''); },
            create: handleCreateFile,
        },
        closeBoth: () => { setIsCreatingFolder(false); setIsCreatingFile(false); },
    };
};
