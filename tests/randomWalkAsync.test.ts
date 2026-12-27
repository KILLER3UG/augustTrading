/** The simulation in a web worker: it gives the same answer as the main thread, and survives a worker that hangs or crashes. */
import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { simulateRandomWalk, type RandomWalkConfig } from '../src/services/analysis/monteCarlo/randomWalk';
import { simulateRandomWalkAsync } from '../src/services/analysis/monteCarlo/randomWalkAsync';

const setup: RandomWalkConfig = {
    entry: 100, stopLoss: 98, takeProfits: [103], direction: 'Long', atr: 1, timeframe: '1h', numSimulations: 50, maxSteps: 30,
};

type Behaviour = 'answer' | 'hang' | 'crash';
let behaviour: Behaviour = 'answer';
let terminated = 0;

class FakeWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: { message: string }) => void) | null = null;
    postMessage({ id, config }: { id: number; config: RandomWalkConfig }): void {
        const now = behaviour;
        queueMicrotask(() => {
            if (now === 'answer') this.onmessage?.({ data: { id, result: simulateRandomWalk(config) } });
            if (now === 'crash') this.onerror?.({ message: 'boom' });
        });
    }
    terminate(): void { terminated += 1; }
}

const useWorker = (next: Behaviour): void => {
    behaviour = next;
    (globalThis as { Worker?: unknown }).Worker = FakeWorker;
};

afterEach(() => {
    delete (globalThis as { Worker?: unknown }).Worker;
    mock.timers.reset();
});

describe('random walk in a worker', () => {
    it('runs on the main thread when there are no workers', async () => {
        assert.deepEqual(await simulateRandomWalkAsync(setup), simulateRandomWalk(setup));
    });

    it('returns what the worker answers', async () => {
        useWorker('answer');
        assert.deepEqual(await simulateRandomWalkAsync(setup), simulateRandomWalk(setup));
    });

    it('replaces a worker that hangs and still answers', async () => {
        mock.timers.enable({ apis: ['setTimeout'] });
        useWorker('hang');
        const before = terminated;
        const answer = simulateRandomWalkAsync(setup);
        mock.timers.tick(10_000);
        assert.deepEqual(await answer, simulateRandomWalk(setup));
        assert.equal(terminated, before + 1);
    });

    it('fails only the request of the worker that crashed', async () => {
        useWorker('crash');
        const crashed = simulateRandomWalkAsync(setup);
        behaviour = 'answer';
        const fine = simulateRandomWalkAsync(setup);
        await assert.rejects(crashed, /boom/);
        assert.deepEqual(await fine, simulateRandomWalk(setup));
    });
});
