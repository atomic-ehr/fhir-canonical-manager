/**
 * What a manager can compute again it keeps in a cache of `@atomic-ehr/core` — the one given
 * (`Config.cache`, shared with the other libraries of an application) or one of its own
 * (docs/cache.md). What it cannot compute again — the index, the list of packages, what it
 * said — is its state and is never put there.
 */

import { type Cache, createCache } from "@atomic-ehr/core";
import { FcmError } from "./errors.js";

export { type Cache, createCache };

/** The cache to keep in: the one given, or a new one. Anything else given is an error. */
export function cacheOf(given: Cache | undefined, where: string): Cache {
    if (given === undefined) return createCache();
    const methods: (keyof Cache)[] = ["namespace", "clear", "stats"];
    if (methods.some((method) => typeof (given as Partial<Cache> | null)?.[method] !== "function")) {
        throw new FcmError("INVALID_CONFIG", `${where}: cache is not a cache — give createCache() or leave it out`);
    }
    return given;
}

/**
 * The keys of one manager inside a namespace it shares with others: `key(name)` names an
 * answer of this manager, `mine(key)` says whether a key is one of its own — what it forgets
 * when its answers change, without touching the others'.
 */
export function ownKeys(instance: string): { key: (name: string) => string; mine: (key: string) => boolean } {
    const prefix = `${instance}:`;
    return { key: (name) => prefix + name, mine: (key) => key.startsWith(prefix) };
}
