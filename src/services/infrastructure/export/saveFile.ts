/** Gives the trader a file: shared from a phone, downloaded in a browser and on the desktop. */

import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { isNativePlatform } from '../runtimePlatform';

/** After a success, `error` can still say where the file went instead. */
interface SaveResult {
    success: boolean;
    error?: string;
}

/** Longer texts don't go to the clipboard. */
const MAX_CLIPBOARD_CHARS = 1_000_000;
/** Some browsers stop the download when the address is released too early. */
const RELEASE_URL_AFTER_MS = 10_000;

const messageOf = (error: unknown): string | undefined => (error as { message?: string }).message;

const wasCancelled = (error: unknown): boolean => /cancel|abort|dismiss/.test(messageOf(error) ?? '');

/** For when sharing fails: into the Downloads folder, or else to the clipboard. */
const saveWithoutSharing = async (content: string, filename: string): Promise<SaveResult> => {
    try {
        await Filesystem.writeFile({
            path: `Download/${filename}`,
            data: content,
            directory: Directory.ExternalStorage,
            encoding: Encoding.UTF8,
            recursive: true,
        });
        return { success: true, error: `Saved to Downloads folder: ${filename}` };
    } catch (error) {
        console.error('[ExportService] Fallback also failed:', error);
    }
    try {
        if (navigator.clipboard && content.length < MAX_CLIPBOARD_CHARS) {
            await navigator.clipboard.writeText(content);
            return { success: true, error: 'Backup copied to clipboard. Paste into a text file to save.' };
        }
    } catch (error) {
        console.error('[ExportService] Clipboard fallback failed:', error);
    }
    return { success: false, error: 'Export failed. Data may be too large. Try exporting less data.' };
};

const shareFromPhone = async (content: string, filename: string): Promise<SaveResult> => {
    try {
        const { uri } = await Filesystem.writeFile({
            path: filename,
            data: content,
            directory: Directory.Cache,
            encoding: Encoding.UTF8,
        });
        try {
            // The file and not its text: Android crashes when more than about 1 MB is shared as text.
            await Share.share({ title: 'August Backup', url: uri, dialogTitle: 'Save or Share Your Backup' });
            return { success: true };
        } catch (error) {
            if (wasCancelled(error)) return { success: true };
            console.warn('[ExportService] Share failed, trying fallback copy:', error);
            return await saveWithoutSharing(content, filename);
        }
    } catch (error) {
        console.error('[ExportService] Native export failed:', error);
        return { success: false, error: `Export failed: ${messageOf(error) || 'Unknown error'}. Try reducing trade log size.` };
    }
};

const download = (content: string, filename: string): SaveResult => {
    try {
        const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(url), RELEASE_URL_AFTER_MS);
        return { success: true };
    } catch (error) {
        console.error('[ExportService] Web export failed:', error);
        return { success: false, error: `Export failed: ${messageOf(error) || 'Unknown error'}` };
    }
};

export const exportTextAsFile = async (content: string, filename: string): Promise<SaveResult> =>
    isNativePlatform() ? shareFromPhone(content, filename) : download(content, filename);

export const exportDataAsFile = (data: unknown, filename: string): Promise<SaveResult> =>
    exportTextAsFile(JSON.stringify(data, null, 2), filename);
