/** Runs the random walk simulation in a web worker, and on the main thread when there is no worker or it does not answer. */

import { simulateRandomWalk, type RandomWalkConfig } from './randomWalk';
import type { MonteCarloResult } from './summarizePaths';

const MAX_WORKERS = 4;
const TIMEOUT_MS = 10_000;

interface Request {
    worker: Worker;
    resolve: (result: MonteCarloResult) => void;
    reject: (error: Error) => void;
}

const workers: Worker[] = [];
const requests = new Map<number, Request>();
let nextWorker = 0;
let lastId = 0;

const dropWorker = (worker: Worker): void => {
    const index = workers.indexOf(worker);
    if (index >= 0) workers.splice(index, 1);
    nextWorker = 0;
    try {
        worker.terminate();
    } catch (err) {
        console.warn('[MonteCarlo] Worker terminate failed:', err);
    }
};

const startWorker = (): Worker => {
    const worker = new Worker(new URL('./randomWalk.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<{ id: number; result?: MonteCarloResult; error?: string }>) => {
        const request = requests.get(data.id);
        requests.delete(data.id);
        if (data.result) request?.resolve(data.result);
        else request?.reject(new Error(data.error));
    };
    // Only the requests of the worker that crashed fail. The others are still running.
    worker.onerror = event => {
        for (const [id, request] of requests) {
            if (request.worker !== worker) continue;
            requests.delete(id);
            request.reject(new Error(event.message || 'Worker crashed'));
        }
        dropWorker(worker);
    };
    return worker;
};

const pickWorker = (): Worker => {
    if (workers.length < MAX_WORKERS) workers.push(startWorker());
    return workers[nextWorker++ % workers.length];
};

export const simulateRandomWalkAsync = async (config: RandomWalkConfig): Promise<MonteCarloResult> => {
    if (typeof Worker === 'undefined') return simulateRandomWalk(config);
    const id = ++lastId;
    const worker = pickWorker();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), TIMEOUT_MS); });
    const answer = new Promise<MonteCarloResult>((resolve, reject) => {
        requests.set(id, { worker, resolve, reject });
        worker.postMessage({ id, config });
    });
    try {
        const result = await Promise.race([answer, timedOut]);
        if (result) return result;
        console.warn('[MonteCarlo] Worker timed out — falling back to synchronous simulation');
        requests.delete(id);
        dropWorker(worker);
        return simulateRandomWalk(config);
    } finally {
        clearTimeout(timer);
    }
};
