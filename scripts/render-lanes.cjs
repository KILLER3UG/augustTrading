/**
 * The parts of render-probe. Each opens its own page with the same profile, so they can run at the same time.
 * `probe:fast` and tests/verifyParts.test.ts read this list too. `npm run render-probe` without a lane runs all of them
 * in one page, in this order.
 */
'use strict';

module.exports.RENDER_LANES = ['core', 'records', 'journal'];
