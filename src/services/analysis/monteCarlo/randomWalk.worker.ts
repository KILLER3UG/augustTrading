/** Runs the random walk simulation away from the screen, so that the app does not freeze. */

import { simulateRandomWalk, type RandomWalkConfig } from './randomWalk';

self.onmessage = ({ data }: MessageEvent<{ id: number; config: RandomWalkConfig }>) => {
    try {
        self.postMessage({ id: data.id, result: simulateRandomWalk(data.config) });
    } catch (error) {
        self.postMessage({ id: data.id, error: error instanceof Error ? error.message : 'Unknown worker error' });
    }
};
