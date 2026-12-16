import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { biasLean } from '../src/components/trade/BiasChips';

const chip = (tone: 'bull' | 'bear' | 'neutral' | 'vwap', text = tone) => ({ tone, text }) as never;

describe('biasLean — the folded bias read', () => {
    it('counts only directional reads: VWAP never tips the lean', () => {
        assert.deepEqual(biasLean([chip('bear'), chip('bear'), chip('vwap')]), { text: 'Bearish 2/2', tone: 'bear' });
    });
    it('a split is Mixed, never a side picked by order', () => {
        assert.deepEqual(biasLean([chip('bull'), chip('bear')]), { text: 'Mixed 1/2', tone: 'neutral' });
        assert.deepEqual(biasLean([chip('bear'), chip('bull')]), { text: 'Mixed 1/2', tone: 'neutral' });
    });
    it('a majority names its share', () => {
        assert.deepEqual(biasLean([chip('bull'), chip('bull'), chip('bear')]), { text: 'Bullish 2/3', tone: 'bull' });
    });
    it('no directional read → no summary (the plain list shows instead)', () => {
        assert.equal(biasLean([chip('vwap'), chip('neutral')]), null);
    });
});
