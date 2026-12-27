/** Passes text from the tool loop, which reports it by callback, to a generator. */
export function createLiveText(onReset: (() => void) | undefined) {
    const pending: Array<{ generation: number; text: string }> = [];
    let wake: (() => void) | null = null;
    let settled = false;
    let generation = 0;
    let shownSinceReset = false;
    let streamed = false;
    let wiped = false;
    const wakeUp = (): void => {
        wake?.();
        wake = null;
    };

    return {
        /** Some text was sent. */
        get streamed() { return streamed; },
        /** Text that was already sent had to be cleared. */
        get wiped() { return wiped; },
        push(text: string): void {
            streamed = true;
            shownSinceReset = true;
            pending.push({ generation, text });
            wakeUp();
        },
        reset(): void {
            generation += 1; // text still waiting belongs to the cleared answer
            if (shownSinceReset) wiped = true;
            shownSinceReset = false;
            onReset?.();
        },
        settle(): void {
            settled = true;
            wakeUp();
        },
        /** Yields the text until `settle` is called. */
        async *read(): AsyncGenerator<string, void, unknown> {
            for (;;) {
                const next = pending.shift();
                if (next) {
                    if (next.generation === generation) yield next.text;
                } else if (settled) {
                    return;
                } else {
                    await new Promise<void>(resolve => { wake = resolve; });
                }
            }
        },
    };
}
