
import React from 'react';
import type { PersonalizedLearningProfile } from '../../../services/learning/SelfLearningService';
import { getWinRateColor } from './shared';

import { SurfaceTitle } from '../../ui/SurfaceTitle';
/**
 * Header + the two headline numbers.
 *
 * The three "meta-calibration" cards that used to sit here (worth-gate
 * precision, refinement recovery, eval agreement) were deleted on 2026-11-06
 * with the module behind them: every recorder in that store belonged to the
 * retired skill lifecycle, so nothing wrote a sample and the cards could only
 * ever print '—'. A metric that cannot be non-empty is not a measurement.
 */
export const ProfileHeader: React.FC<{
    profile: PersonalizedLearningProfile;
}> = ({ profile }) => {
    return (
        <>
            {/* Header */}
            <div className="text-center pb-3 sm:pb-4 border-b border-hairline">
                <SurfaceTitle className="mb-1">AI Learning Profile</SurfaceTitle>
                <p className="text-ui-xs sm:text-ui-sm text-zinc-500">
                    Based on {profile.totalAnalyzedTrades} analyzed trades
                </p>
            </div>

            {/* Overall Performance */}
            <div className="grid grid-cols-2 gap-2 sm:gap-4">
                <div className="bg-gradient-to-br from-zinc-900/60 to-zinc-900 rounded-bubble p-3 sm:p-4 border border-hairline">
                    <p className="text-ui-2xs sm:text-ui-sm text-zinc-400 uppercase tracking-wider mb-1">Win Rate</p>
                    <p className={`text-2xl sm:text-3xl font-bold ${getWinRateColor(profile.overallWinRate)}`}>
                        {profile.overallWinRate}%
                    </p>
                </div>
                <div className="bg-surface-panel rounded-bubble p-3 sm:p-4 border border-zinc-800/80">
                    <p className="text-ui-2xs sm:text-ui-sm text-zinc-500 uppercase tracking-wider mb-1">Trades</p>
                    <p className="text-2xl sm:text-3xl font-bold text-white">
                        {profile.totalAnalyzedTrades}
                    </p>
                </div>
            </div>
        </>
    );
};

export default ProfileHeader;
