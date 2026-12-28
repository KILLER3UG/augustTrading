import { useEffect, useRef, useState } from 'react';
import {
    readChartIndicatorSettings, subscribeChartIndicatorSettings, writeChartIndicatorSettings,
    type ChartIndicatorId, type ChartIndicatorSettings,
} from '../../../../services/trade/chartIndicatorSettings';
import { getActiveUsername } from '../../../../utils/activeUser';
import type { ChartRefs } from './useChartRefs';

/** Which studies are on, saved per user, and where the anchored VWAP starts, which is not saved. */
export const useStudySettings = (refs: ChartRefs) => {
    const [settings, setSettings] = useState<ChartIndicatorSettings>(
        () => readChartIndicatorSettings(getActiveUsername() || 'default'),
    );
    const [avwapAnchor, setAvwapAnchor] = useState<number | null>(null);

    // Saves each change once. Saving sends the same object back through the subscription below, which `lastWritten`
    // recognizes. The first run has only the value just read.
    const lastWritten = useRef<ChartIndicatorSettings | null>(null);
    const isFirstRun = useRef(true);
    useEffect(() => {
        if (isFirstRun.current) { isFirstRun.current = false; return; }
        if (lastWritten.current === settings) return;
        lastWritten.current = settings;
        writeChartIndicatorSettings(getActiveUsername() || 'default', settings);
        // Turning it on again starts from a new candle.
        if (!settings.visible.avwap) {
            refs.avwapAnchor.current = null;
            setAvwapAnchor(null);
        }
    }, [refs, settings]);

    // The model can switch studies too.
    useEffect(() => subscribeChartIndicatorSettings(setSettings), []);

    // Don't save in here: that tells the subscribers at once, and the study would be switched twice.
    const toggleStudy = (id: ChartIndicatorId): void =>
        setSettings(prev => ({ visible: { ...prev.visible, [id]: !prev.visible[id] } }));

    return { settings, toggleStudy, avwapAnchor, setAvwapAnchor };
};
