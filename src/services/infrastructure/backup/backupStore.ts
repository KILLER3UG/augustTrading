import { isNativePlatform } from '../runtimePlatform';
import type { BackupStore } from './backup';
import { phoneBackups } from './phoneBackups';
import { webBackups } from './webBackups';

/** Files on a phone, where the system may clear IndexedDB. IndexedDB in the browser and the desktop app. */
export const backupStore = (): BackupStore => (isNativePlatform() ? phoneBackups : webBackups);
