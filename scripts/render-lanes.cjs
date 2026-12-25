/**
 * The lanes of render-probe: one list, read by the probe, by `probe:fast` and by
 * the test that holds CI to it (tests/verifyParts.test.ts).
 *
 * A lane boots its own page, writes the same seeded profile and runs its own part
 * of the checks, so lanes can run at the same time. `npm run render-probe` with
 * no lane runs every part in one page, in this order.
 */
'use strict';

module.exports.RENDER_LANES = ['core', 'records', 'journal'];
