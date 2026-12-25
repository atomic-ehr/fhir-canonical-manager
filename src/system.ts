/**
 * The manager as a step of `system()` of `@atomic-ehr/core` (docs/cache.md, "Sharing one cache"):
 *
 *   const { ctx, destroy } = await system()
 *     .use(() => ({ cache: createCache() }))
 *     .use(provideCanonicals({ packages, workingDir }), closeCanonicals)
 *     .start();
 *   await ctx.fcm.resolveEntry(url);
 *
 * `createCanonicalManager(config)` and `init()` do the same by hand; the step is for an application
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
            "provideCanonicals keeps in the cache of the context (ctx.cache) and takes no cache of its own; a manager with its own cache is createCanonicalManager({ cache })",
        );
    }
    // The options are taken now: what is written into `config` after this is not read.
    const taken = { ...config };
    return async (ctx) => {
        // Without a cache in the context the manager would make one of its own, and the
        // application would share nothing without being told: the compiler says it in
        // TypeScript, this says it everywhere else. Something that is not a cache is refused by
        // the manager itself (INVALID_CONFIG).
        const cache: unknown = (ctx as { cache?: unknown } | undefined)?.cache;
        if (cache === undefined || cache === null) {
            throw new FcmError(
                "INVALID_CONFIG",
                "provideCanonicals needs the cache of the context (ctx.cache): put a step that gives it before this one — .use(() => ({ cache: createCache() }))",
            );
        }
        const fcm = createCanonicalManager({ ...taken, cache: cache as Cache });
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
