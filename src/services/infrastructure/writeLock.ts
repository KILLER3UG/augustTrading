/** One write to the app's database at a time. */

/**
 * Makes a function that runs its work one after another. A failed one doesn't stop the next. Never call it again from
 * inside the work: that call would wait forever.
 */
export const oneAtATime = () => {
    let last: Promise<unknown> = Promise.resolve();
    return <T>(work: () => Promise<T>): Promise<T> => {
        const result = last.then(work, work);
        last = result.catch(() => undefined);
        return result;
    };
};

/**
 * For every write to SQLite and IndexedDB. A SQLite connection can't have two transactions, and undoing one would undo the
 * writes of the other.
 */
export const runExclusiveWrite = oneAtATime();
