// One change at a time: a reader waits for the change that is going on.

import type { ManagerState } from "./state.js";

export const settled = async (state: ManagerState): Promise<void> => {
    while (state.mutating > 0) await state.mutation;
};

export const exclusive = <T>(state: ManagerState, work: () => Promise<T>): Promise<T> => {
    state.mutating += 1;
    const run = state.mutation.then(work);
    state.mutation = run
        .then(
            () => undefined,
            () => undefined,
        )
        .finally(() => {
            state.mutating -= 1;
        });
    return run;
};
