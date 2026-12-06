/**
 * localStorageBackupAudit — every raw `localStorage.setItem` key in `src/**`
 * must be either backed up (RAW_LOCAL_STORAGE_PREFIXES or PREF_KEYS) or named
 * in EPHEMERAL_LOCAL_STORAGE_KEYS. The scan is static and offline; a generic
 * pass-through writer (`storeBackend`, `StorageService`, `ExportService`) is
 * skipped because its key is supplied by the owner it serves.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    EPHEMERAL_LOCAL_STORAGE_KEYS,
    RAW_LOCAL_STORAGE_PREFIXES,
} from '../src/services/infrastructure/ExportService';
import { PREF_KEYS } from '../src/services/infrastructure/PreferencesService';
import {
    auditLocalStorageKeys,
    type LocalStorageKeySource,
} from '../src/services/infrastructure/localStorageKeyAuditCore';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC = path.join(ROOT, 'src');

const sourceFiles = (dir: string): LocalStorageKeySource[] => {
    const out: LocalStorageKeySource[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...sourceFiles(abs));
        } else if (/\.(ts|tsx)$/.test(entry.name)) {
            out.push({
                path: path.relative(ROOT, abs).replace(/\\/g, '/'),
                text: fs.readFileSync(abs, 'utf8'),
            });
        }
    }
    return out;
};

describe('localStorage backup audit', () => {
    it('every raw setItem key is backed up or explicitly ephemeral', () => {
        const result = auditLocalStorageKeys(sourceFiles(SRC), {
            coveredPrefixes: [...RAW_LOCAL_STORAGE_PREFIXES, ...Object.values(PREF_KEYS)],
            ephemeralKeys: EPHEMERAL_LOCAL_STORAGE_KEYS,
            prefKeys: PREF_KEYS,
            skipPaths: [
                // Generic pass-through writers: the key is supplied by the owner.
                'src/services/infrastructure/storeBackend.ts',
                'src/services/infrastructure/StorageService.ts',
                'src/services/infrastructure/ExportService.ts',
                // This scanner names `localStorage.setItem` in its own source.
                'src/services/infrastructure/localStorageKeyAuditCore.ts',
                // Generic safeSetItem(key, value) helper; the owner call is a
                // separate `safeSetItem('candidate_lessons_v1_…')` write.
                'src/services/learning/candidateRuleLoop.ts',
                // Generic hook: `storageKey` is an option supplied by its
                // callers (`nav_rail_expanded_px_v1`, `right_panel_width_v1`).
                'src/hooks/useColumnResize.ts',
                // Generic `write(prefix, items)` helper; callers pass
                // `agents_bots_v1` / `agents_groups_v1`.
                'src/services/agents/agentRoster.ts',
            ],
        });
        assert.ok(result.findings.length > 20, `scanner found only ${result.findings.length} writers`);
        assert.deepEqual(
            result.unresolved.map(f => `${f.path}: ${f.expression}`),
            [],
            'unresolved setItem key expressions — add a resolver or an explicit owner list',
        );
        assert.deepEqual(
            result.uncovered.map(f => `${f.path}: ${f.key}`),
            [],
            'setItem keys missing from ExportService.RAW_LOCAL_STORAGE_PREFIXES / PREF_KEYS / EPHEMERAL',
        );
    });
});
