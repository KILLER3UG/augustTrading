import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { API_FORMAT_LABELS, parseApiFormat } from '../src/types/provider';
import { validateProviderUrl } from '../src/utils/providerUrlValidation';
import { isProviderReady } from '../src/utils/providerUtils';
import {
    buildLocalCliProviderConfig,
    isLocalCliUrl,
    isValidLocalCliModelId,
    LOCAL_CLI_PRESETS,
    localCliWebFallbackTransport,
} from '../src/services/providers/localCliProvider';

describe('Phase 5: Allowlisted Local CLI Subscription Bridge', () => {
    it('validates only allowlisted cli:// backends and blocks arbitrary executables or shell tricks', () => {
        for (const ok of ['cli://claude', 'cli://codex', 'cli://gemini', 'cli://claude/']) {
            const res = validateProviderUrl(ok);
            assert.equal(res.valid, true, `expected valid for ${ok}`);
            assert.equal(isLocalCliUrl(ok), true);
        }
        for (const bad of ['cli://bash', 'cli://cmd.exe', 'cli://powershell', 'cli://claude;whoami', 'cli://../../bin/sh']) {
            const res = validateProviderUrl(bad);
            assert.equal(res.valid, false, `expected invalid for ${bad}`);
            assert.equal(isLocalCliUrl(bad), false);
        }
    });

    it('parses local_cli format and builds runtime-only configs with zero hardcoded models', () => {
        assert.equal(parseApiFormat('local_cli'), 'local_cli');
        assert.ok(API_FORMAT_LABELS.local_cli.includes('Local CLI'));

        const cfg = buildLocalCliProviderConfig(LOCAL_CLI_PRESETS[0], 'my-custom-runtime-model');
        assert.equal(cfg.apiFormat, 'local_cli');
        assert.equal(cfg.baseUrl, 'cli://claude');
        assert.deepEqual(cfg.models, ['my-custom-runtime-model']);
        assert.equal(cfg.modelOverrides?.['my-custom-runtime-model']?.supportsTools, false);
        assert.equal(cfg.modelOverrides?.['my-custom-runtime-model']?.inputTypes?.image, false);

        // Regression: keyless allowlisted local_cli provider MUST be recognized as ready
        assert.equal(isProviderReady({ ...cfg, id: 'cli-claude', isBuiltIn: false }), true);
        assert.equal(isProviderReady({ ...cfg, id: 'cli-bad', isBuiltIn: false, baseUrl: 'cli://bash' }), false);

        // Reject flag-like or shell-injection model IDs
        assert.equal(isValidLocalCliModelId('--dangerously-skip-permissions'), false);
        assert.equal(isValidLocalCliModelId('model && dir'), false);
        assert.throws(() => buildLocalCliProviderConfig(LOCAL_CLI_PRESETS[0], '--evil'));
    });

    it('fails closed clearly when invoked outside the desktop shell', async () => {
        const cfg = buildLocalCliProviderConfig(LOCAL_CLI_PRESETS[1], 'default');
        await assert.rejects(
            () => localCliWebFallbackTransport({ ...cfg, id: 'cli-1', isBuiltIn: false }),
            /requires the August desktop app/i,
        );
    });
});
