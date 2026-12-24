/**
 * The manager as a step of `system()` of `@atomic-ehr/core` (docs/cache.md, "Sharing one cache"):
 *
 *   const { ctx, destroy } = await system()
 *     .use(() => ({ cache: createCache() }))
 *     .use(provideCanonicals({ packages, workingDir }), closeCanonicals)
 *     .start();
 *   await ctx.fcm.resolveEntry(url);
 *
 * `CanonicalManager(config)` and `init()` do the same by hand; the step is for an application
 * that builds one context for several libraries.
 */

import type { Cache, Provider, StepOptions } from "@atomic-ehr/core";
import { FcmError } from "./errors.js";
import { createCanonicalManager } from "./manager/canonical.js";
import type { CanonicalManager, Config } from "./types/core.js";

/**
 * `ctx.fcm`: a manager made from `config` over the cache of the context and initialized — the
 * packages are installed and indexed when the step returns. The options are those of
 * `CanonicalManager`, without `cache`: what the manager can compute again is kept in `ctx.cache`.
 */
export function provideCanonicals(
    config: Omit<Config, "cache">,
): Provider<{ cache: Cache }, { fcm: CanonicalManager }> {
    // `cache` is the one of the context: an option of that name would be dropped without a word.
    if ((config as { cache?: unknown } | undefined)?.cache !== undefined) {
        throw new FcmError(
            "INVALID_CONFIG",
            "provideCanonicals keeps in the cache of the context (ctx.cache) and takes no cache of its own; a manager with its own cache is CanonicalManager({ cache })",
        );
    }
    return async (ctx) => {
        const fcm = createCanonicalManager({ ...config, cache: ctx.cache });
        await fcm.init();
        return { fcm };
    };
}

/**
 * How the step is closed — the second argument of `use`: the manager is destroyed, and what it
 * kept in the cache of the context is forgotten with it.
 */
export const closeCanonicals: StepOptions<{ fcm: CanonicalManager }> = {
    destroy: ({ fcm }) => fcm.destroy(),
};
