/**
 * Images and files added to a message, for all chats. `attachFiles` adds, `remove` takes one away, `openPicker` opens
 * the file dialog. The caller draws them and the hidden input.
 */

import { useCallback, useRef, useState } from 'react';

export interface Attachment {
    id: string;
    kind: 'image' | 'file';
    name: string;
    /** A data URL for images, the text for other files. Empty while `loading`. */
    payload: string;
    /** Still being read. It already shows, so that the click has an effect, but it isn't sent. */
    loading?: boolean;
}

/** What a send carries besides its words. */
export interface SendOptions {
    /** The trader pressed Full analysis: the turn must look things up. */
    fullAnalysis?: boolean;
    /** What was there when Send was pressed, for a message that had to wait. What is there now belongs to the next one. */
    held?: Attachment[];
    /** Called when the message wasn't sent after all, so that the caller can keep its text. */
    onUnsent?: () => void;
}

/** What the analysis pipeline takes for a vision run. */
interface PipelineImage {
    name: string;
    dataURL: string;
}

/** Four is the dock's ceiling; two surfaces, one limit. */
const MAX_ATTACHMENTS = 4;

const newId = (prefix: string): string =>
    `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

export const useChatAttachments = (): {
    attachments: Attachment[];
    fileInputRef: React.MutableRefObject<HTMLInputElement | null>;
    attachFiles: (files: FileList | null) => void;
    add: (entry: { kind: 'image' | 'file'; name: string; payload: string }) => void;
    remove: (id: string) => void;
    clear: () => void;
    openPicker: () => void;
    images: () => PipelineImage[];
} => {
    const [attachments, setAttachments] = useState<Attachment[]>([]);
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    const attachFiles = useCallback((files: FileList | null): void => {
        if (!files) return;
        Array.from(files).slice(0, MAX_ATTACHMENTS - attachments.length).forEach(file => {
            const kind: Attachment['kind'] = file.type.startsWith('image/') ? 'image' : 'file';
            const id = newId('at');
            // Shows at once as loading; the content follows.
            setAttachments(prev => (prev.length >= MAX_ATTACHMENTS
                ? prev
                : [...prev, { id, kind, name: file.name, payload: '', loading: true }]));
            const reader = new FileReader();
            reader.onload = () => {
                const payload = String(reader.result ?? '');
                if (!payload) {
                    setAttachments(prev => prev.filter(a => a.id !== id));
                    return;
                }
                setAttachments(prev => prev.map(a => (a.id === id
                    ? { ...a, payload, loading: false }
                    : a)));
            };
            reader.onerror = () => {
                // A failed read removes its chip — a stuck spinner on a file
                // that will never arrive is worse than no chip at all.
                setAttachments(prev => prev.filter(a => a.id !== id));
            };
            if (file.type.startsWith('image/')) reader.readAsDataURL(file);
            else reader.readAsText(file);
        });
    }, [attachments.length]);

    /** A file read elsewhere — the chart-snapshot button hands in a PNG the
     *  picker never saw. */
    const add = useCallback((entry: { kind: 'image' | 'file'; name: string; payload: string }): void => {
        if (!entry.payload) return;
        setAttachments(prev => (prev.length >= MAX_ATTACHMENTS
            ? prev
            : [...prev, { id: newId(entry.kind === 'image' ? 'shot' : 'at'), ...entry }]));
    }, []);

    const remove = useCallback((id: string): void => {
        setAttachments(prev => prev.filter(a => a.id !== id));
    }, []);

    /** Empties the list. Sending takes `attachments` before this. */
    const clear = useCallback((): void => {
        setAttachments([]);
    }, []);

    const openPicker = useCallback((): void => {
        fileInputRef.current?.click();
    }, []);

    const images = useCallback((): PipelineImage[] => attachments
        .filter(a => a.kind === 'image' && !a.loading && a.payload)
        .map(a => ({ name: a.name, dataURL: a.payload })), [attachments]);

    return { attachments, fileInputRef, attachFiles, add, remove, clear, openPicker, images };
};
