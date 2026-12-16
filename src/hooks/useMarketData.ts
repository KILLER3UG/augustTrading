import { useState, useEffect } from 'react';
import { HybridDataPacket } from '../services/analysis/HybridIntelligenceService';
import { MonteCarloResult, LabeledMonteCarloResult } from '../services/analysis/MonteCarloService';
import { LiveBacktestResult } from '../services/backtesting/LiveBacktestService';
import { SLOptimization } from '../services/backtesting/StopLossOptimizerService';
import { pingBinanceAPI } from '../services/analysis/MarketDataService';
import { devLog } from '../utils/devLog';

export function useMarketData(isHybridIntelligenceEnabled: boolean) {
    const [currentHybridData, setCurrentHybridData] = useState<HybridDataPacket | null>(null);
    const [hybridConnectionStatus, setHybridConnectionStatus] = useState<'disconnected' | 'connecting' | 'connected' | 'error'>('disconnected');
    const [latestMonteCarloResult, setLatestMonteCarloResult] = useState<MonteCarloResult | null>(null);
    const [latestBacktestResult, setLatestBacktestResult] = useState<LiveBacktestResult | null>(null);
    const [perAIMonteCarloResults, setPerAIMonteCarloResults] = useState<LabeledMonteCarloResult[]>([]);
    const [currentSlOptimization, setCurrentSlOptimization] = useState<SLOptimization | null>(null);
    const [currentSuggestedEntryPrice, setCurrentSuggestedEntryPrice] = useState<number | null>(null);
    const [currentEntryTimingScore, setCurrentEntryTimingScore] = useState<{
        score: number;
        timingQuality: string;
        suggestedEntry?: { price: number; reason: string } | null;
    } | null>(null);

    // Check Binance API connection when Hybrid Intelligence is enabled
    useEffect(() => {
        let intervalId: NodeJS.Timeout | null = null;
        let retryTimeoutId: ReturnType<typeof setTimeout> | null = null;
        let disposed = false;
        let retryCount = 0;

        const isEnabled = (): boolean => !disposed && isHybridIntelligenceEnabled;

        const checkConnection = async () => {
            if (isEnabled()) {
                // Only show "connecting" if we are currently disconnected or in error state
                // This prevents flickering "connecting..." when we are already connected
                setHybridConnectionStatus(prev => (prev === 'connected' ? 'connected' : 'connecting'));

                try {
                    const isConnected = await pingBinanceAPI();

                    if (!isEnabled()) return;
                    if (isConnected) {
                        setHybridConnectionStatus('connected');
                        retryCount = 0; // Reset retries on success
                    } else {
                        // Soft failure handling: Don't show error immediately, retry once
                        if (retryCount < 1) {
                            retryCount++;
                            devLog('[Hybrid Intelligence] Connection check failed, retrying silently...');
                            retryTimeoutId = setTimeout(checkConnection, 1000); // Quick retry
                        } else {
                            setHybridConnectionStatus('error');
                        }
                    }
                } catch {
                    if (!isEnabled()) return;
                    setHybridConnectionStatus('error');
                }
            } else {
                setHybridConnectionStatus('disconnected');
            }
        };

        if (isHybridIntelligenceEnabled) {
            checkConnection();
            // Re-check connection every 60 seconds (less aggressive than 30s)
            intervalId = setInterval(checkConnection, 60000);

            // Pause the connection check when the tab is hidden.
            const handleVisibilityChange = () => {
                if (document.visibilityState === 'visible') {
                    checkConnection(); // Re-check immediately on return
                    if (!intervalId) {
                        intervalId = setInterval(checkConnection, 60000);
                    }
                } else {
                    if (intervalId) {
                        clearInterval(intervalId);
                        intervalId = null;
                    }
                }
            };
            document.addEventListener('visibilitychange', handleVisibilityChange);

            return () => {
                disposed = true;
                if (intervalId) clearInterval(intervalId);
                if (retryTimeoutId) clearTimeout(retryTimeoutId);
                document.removeEventListener('visibilitychange', handleVisibilityChange);
            };
        } else {
            disposed = true;
            setHybridConnectionStatus('disconnected');
        }
    }, [isHybridIntelligenceEnabled]);

    return {
        currentHybridData,
        setCurrentHybridData,
        hybridConnectionStatus,
        setHybridConnectionStatus,
        latestMonteCarloResult,
        setLatestMonteCarloResult,
        latestBacktestResult,
        setLatestBacktestResult,
        perAIMonteCarloResults,
        setPerAIMonteCarloResults,
        currentSlOptimization,
        setCurrentSlOptimization,
        currentSuggestedEntryPrice,
        setCurrentSuggestedEntryPrice,
        currentEntryTimingScore,
        setCurrentEntryTimingScore,
    };
}
