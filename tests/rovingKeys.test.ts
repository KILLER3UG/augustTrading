import test from 'node:test';
import assert from 'node:assert/strict';
import { nextRovingIndex } from '../src/components/shared/rovingKeys';

test('arrows wrap inside a horizontal tablist and ignore the cross axis', () => {
    assert.equal(nextRovingIndex('ArrowRight', 2, 3, 'horizontal'), 0);
    assert.equal(nextRovingIndex('ArrowLeft', 0, 3, 'horizontal'), 2);
    assert.equal(nextRovingIndex('ArrowDown', 1, 3, 'horizontal'), null);
});

test('Home and End jump to the edges on every orientation', () => {
    assert.equal(nextRovingIndex('Home', 2, 5, 'vertical'), 0);
    assert.equal(nextRovingIndex('End', 0, 5, 'both'), 4);
});

test('a menu entered from outside lands on the first or last item', () => {
    assert.equal(nextRovingIndex('ArrowDown', -1, 4, 'vertical'), 0);
    assert.equal(nextRovingIndex('ArrowUp', -1, 4, 'vertical'), 3);
});

test('an empty composite and a foreign key move nothing', () => {
    assert.equal(nextRovingIndex('ArrowDown', 0, 0, 'vertical'), null);
    assert.equal(nextRovingIndex('a', 0, 3, 'both'), null);
});
