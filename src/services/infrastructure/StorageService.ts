/** Stores the app's data: trades and profiles through dbService, settings in localStorage. */

import * as dbService from './dbService';
import { UserProfile, LoggedTrade, LearningRule } from '../../types';
import { normalizeLearningRules } from '../../utils/learningRuleFormat';

enum StorageKey {
    LEARNING_RULES = 'learning_rules_v2',
    INSIGHT_KNOWLEDGE_BASE = 'insight_knowledge_base',
    APP_SETTINGS = 'august_app_settings',
    LAST_USER = 'last_active_user'
}

class UnifiedStorageService {

    // Settings

    /**
     * Save a simple value or object to local storage
     */
    saveSetting<T>(key: string, value: T): void {
        try {
            const serialized = JSON.stringify(value);
            localStorage.setItem(key, serialized);
        } catch (e) {
            console.error(`[StorageService] Failed to save setting ${key}:`, e);
        }
    }

    /**
     * Load a simple value or object from local storage
     */
    loadSetting<T>(key: string, defaultValue: T): T {
        try {
            const item = localStorage.getItem(key);
            if (!item) return defaultValue;
            return JSON.parse(item) as T;
        } catch {
            console.warn(`[StorageService] Failed to load setting ${key}, using default.`);
            return defaultValue;
        }
    }

    /**
     * Remove a setting
     */
    removeSetting(key: string): void {
        localStorage.removeItem(key);
    }

    // Trades and profiles

    /**
     * Save the entire user profile (delegates to dbService)
     */
    async saveUserProfile(username: string, data: Partial<Omit<UserProfile, 'username'>>): Promise<void> {
        return dbService.saveUserProfile(username, data);
    }

    /**
     * Get user profile (delegates to dbService)
     */
    async getUserProfile(username: string): Promise<UserProfile | undefined> {
        return dbService.getUserProfile(username);
    }

    /**
     * Get all usernames
     */
    async getAllUsernames(): Promise<string[]> {
        return dbService.getAllUsernames();
    }

    // Other data

    /** Per profile, or one trader's rules would reach another's analyses. */
    private scopedKey(key: string): string {
        const username = localStorage.getItem('last_active_user') || 'default';
        return `${key}_${username}`;
    }

    /**
     * Load Learning Rules (per active user)
     */
    loadLearningRules(): { rules: LearningRule[]; lastUpdated: string; version: number } {
        const scoped = this.scopedKey(StorageKey.LEARNING_RULES);
        const stored = this.loadSetting<{ rules: LearningRule[]; lastUpdated: string; version?: number } | null>(scoped, null);
        if (stored) {
            // Older rules had other fields. Change them and store them once.
            const normalized = normalizeLearningRules(stored.rules);
            const lastUpdated = stored.lastUpdated || new Date().toISOString();
            if (normalized.migrated) {
                this.saveSetting(scoped, { version: 2, rules: normalized.rules, lastUpdated });
            }
            return { version: 2, rules: normalized.rules, lastUpdated };
        }

        // An older key without a profile. Move it once and delete it, or the next new profile would get it too.
        const legacy = this.loadSetting<{ rules?: LearningRule[]; lastUpdated?: string } | null>(StorageKey.LEARNING_RULES, null);
        if (legacy && (legacy.rules?.length || legacy.lastUpdated)) {
            const normalized = normalizeLearningRules(legacy.rules);
            const migrated = {
                version: 2,
                rules: normalized.rules,
                lastUpdated: legacy.lastUpdated ?? new Date().toISOString(),
            };
            this.saveSetting(scoped, migrated);
            try {
                localStorage.removeItem(StorageKey.LEARNING_RULES);
            } catch (e) {
                console.warn('[StorageService] Failed to remove legacy learning rules:', e);
            }
            return migrated;
        }
        return { version: 2, rules: [], lastUpdated: new Date().toISOString() };
    }

    /** Also changes older rules when writing, because a backup can bring them in. */
    saveLearningRules(data: { rules: LearningRule[]; lastUpdated: string; version: number }): void {
        const normalized = normalizeLearningRules(data.rules);
        this.saveSetting(this.scopedKey(StorageKey.LEARNING_RULES), {
            version: 2,
            rules: normalized.rules,
            lastUpdated: data.lastUpdated,
        });
    }

    /**
     * Helper: Get Trade Logs for current user (for dashboard stats)
     */
    async getTradeLogs(): Promise<LoggedTrade[]> {
        // A plain text, not JSON, so read it with getItem.
        const username = localStorage.getItem('last_active_user') || 'default';
        const profile = await this.getUserProfile(username);
        return profile?.tradeLog || [];
    }
}

export const storageService = new UnifiedStorageService();
