import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractMatchSnippet, searchQuickOpen } from '../src/utils/quickOpenCore';
import { quantizeDragDimension } from '../src/utils/dragQuantizeCore';
import {
    formatSkillModelOutput,
    formatSkillUri,
    isSafeSkillRelativePath,
    parseSkillUri,
    validateRemoteSkillIndex,
} from '../src/services/learning/skillUriCore';

describe('Phase 5 — quickOpenCore', () => {
    it('shows top 5 recent sessions when query is empty and matches snippets + symbols + skills when typing', () => {
        const sessions = Array.from({ length: 7 }, (_, i) => ({
            id: `s${i}`,
            title: `Session ${i}`,
            symbol: i === 2 ? 'BTCUSDT' : 'ETHUSDT',
            updatedAt: 1000 + i * 100,
            messages: i === 2 ? ['Invalidation sits below 93,850 sweep low on 4h'] : ['hello'],
        }));
        const recent = searchQuickOpen({ query: '', sessions });
        assert.equal(recent.length, 5);
        assert.equal(recent[0].id, 's6');

        const hits = searchQuickOpen({
            query: '93,850',
            sessions,
            symbols: ['BTCUSDT', 'SOLUSDT'],
            skills: [{ slug: 'sweep-entry', name: 'Sweep Entry', description: 'Liquidity sweep' }],
        });
        assert.equal(hits.length, 1);
        assert.equal(hits[0].kind, 'session');
        if (hits[0].kind === 'session') {
            assert.ok(hits[0].snippet?.includes('93,850'));
        }
        assert.ok(extractMatchSnippet('foo bar baz invalidation level 94200 here', '94200')?.includes('94200'));
    });
});

describe('Phase 5 — dragQuantizeCore', () => {
    it('quantizes live drag dimensions in 8px buckets and keeps exact pixels when not dragging', () => {
        assert.equal(quantizeDragDimension(413, 320, 640, true, 8), 416);
        assert.equal(quantizeDragDimension(413, 320, 640, false, 8), 413);
        assert.equal(quantizeDragDimension(200, 320, 640, true, 8), 320);
    });
});

describe('Phase 5 — skillUriCore', () => {
    it('parses canonical skill:// URIs and rejects traversal/cross-origin paths', () => {
        assert.deepEqual(parseSkillUri('skill://btc-sweep/references/notes.md'), {
            slug: 'btc-sweep',
            file: 'references/notes.md',
            uri: 'skill://btc-sweep/references/notes.md',
        });
        assert.equal(parseSkillUri('skill://btc-sweep/../secret.txt'), null);
        assert.equal(parseSkillUri('skill://../escape'), null);
        assert.equal(isSafeSkillRelativePath('templates/plan.md'), true);
        assert.equal(isSafeSkillRelativePath('https://evil.test/x.md'), false);
        assert.equal(formatSkillUri('alpha'), 'skill://alpha');

        const wrapped = formatSkillModelOutput({
            slug: 'alpha',
            name: 'Alpha Playbook',
            body: 'Check 4h liquidity first.',
            companionFiles: ['SKILL.md', 'references/r1.md', 'templates/t1.md'],
        });
        assert.ok(wrapped.includes('<skill_files>'));
        assert.ok(wrapped.includes('skill://alpha/references/r1.md'));
        assert.ok(!wrapped.includes('skill://alpha/SKILL.md'));

        const plans = validateRemoteSkillIndex('https://skills.example.com/pack/', [
            { name: 'good-skill', version: '1.0.0', files: ['SKILL.md', 'references/a.md'] },
            { name: '../bad', files: ['SKILL.md'] },
            { name: 'no-manifest', files: ['references/a.md'] },
        ]);
        assert.equal(plans.length, 1);
        assert.equal(plans[0].name, 'good-skill');
        assert.equal(plans[0].files[1].url, 'https://skills.example.com/pack/good-skill/references/a.md');
    });
});
