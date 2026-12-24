/**
 * A chain of canonical managers asked in order — memory, your own resolvers, the installed
 * packages. A question one of them does not have (`NOT_FOUND`, `NO_MATCH`) goes on to the
 * next; any other error is that manager's answer and is thrown. What is searched is searched
 * in all of them, in order.
 */

import { FcmError, isFcmError, isNotFound } from "./errors.js";
import type {
    CanonicalManager,
    IndexEntry,
    PackageId,
    PackageJson,
    Reference,
    Resource,
    SearchParameter,
} from "./types/index.js";

const notSupported = (what: string): never => {
    throw new FcmError("NOT_SUPPORTED", `${what} is not supported here`);
};

/**
 * One manager that asks `managers` in order. `init()` initializes every one of them; nothing
 * is answered before it. A resource is read from the manager that gave its reference id.
 * Installing packages goes to the first manager that installs them.
 */
export function chainManagers(...managers: CanonicalManager[]): CanonicalManager {
    if (managers.length === 0) throw new FcmError("INVALID_CONFIG", "chainManagers needs at least one manager");
    // Said here, not at the first question: a manager written by hand before `revision()`
    // would make the revision of the whole chain not a number.
    managers.forEach((manager, layer) => {
        if (typeof manager.revision !== "function") {
            throw new FcmError("INVALID_CONFIG", `chainManagers: manager ${layer} has no revision()`);
        }
    });
    // The reference ids this chain hands out, and where each one goes back to. Two managers
    // may use the same id for different resources: the second one gets an id of the chain
    // (`chain-<layer>/<id>`), and a read is given the manager's own id again. An id handed out
    // once keeps meaning the same resource.
    const owner = new Map<string, { manager: CanonicalManager; id: string }>();
    const idOf = new Map<CanonicalManager, Map<string, string>>();
    const own = (manager: CanonicalManager, entry: IndexEntry): IndexEntry => {
        let ids = idOf.get(manager);
        if (!ids) {
            ids = new Map();
            idOf.set(manager, ids);
        }
        let id = ids.get(entry.id);
        if (id === undefined) {
            // The manager's own id when it is free; else an id of the chain that is free too —
            // a manager may itself use an id that looks like one of ours (`chain-1/x`).
            const layer = managers.indexOf(manager);
            let candidate = entry.id;
            for (let n = 0; owner.has(candidate); n++) {
                candidate = n === 0 ? `chain-${layer}/${entry.id}` : `chain-${layer}-${n}/${entry.id}`;
            }
            id = candidate;
            owner.set(id, { manager, id: entry.id });
            ids.set(entry.id, id);
        }
        return id === entry.id ? entry : { ...entry, id };
    };
    const ownAll = (manager: CanonicalManager, entries: IndexEntry[]): IndexEntry[] =>
        entries.map((e) => own(manager, e));
    let initialized = false;
    // The chain's own part of the revision: the ids it hands out are forgotten on destroy and
    // flushCache, so an entry answered after them may carry another id.
    let forgotten = 0;
    const ensureInitialized = () => {
        if (!initialized) throw new FcmError("NOT_INITIALIZED", "CanonicalManager not initialized. Call init() first.");
    };

    const resolveEntry: CanonicalManager["resolveEntry"] = async (url, options) => {
        ensureInitialized();
        // When every manager misses, the answer is the last one's: the chain ends where the
        // installed packages are, and they say what they say.
        let miss: unknown;
        for (const manager of managers) {
            try {
                return own(manager, await manager.resolveEntry(url, options));
            } catch (e) {
                if (!isNotFound(e)) throw e;
                miss = e;
            }
        }
        throw miss;
    };

    const read: CanonicalManager["read"] = async (reference: Reference): Promise<Resource> => {
        ensureInitialized();
        const known = owner.get(reference.id);
        if (known) return known.manager.read({ ...reference, id: known.id });
        // A reference id this chain has not handed out: the manager that has it answers.
        for (const manager of managers) {
            try {
                return await manager.read(reference);
            } catch (e) {
                if (!isFcmError(e, "INVALID_REFERENCE")) throw e;
            }
        }
        throw new FcmError("INVALID_REFERENCE", `Invalid reference ID: ${reference.id}`);
    };

    const each = async <T>(ask: (manager: CanonicalManager) => Promise<T[]>): Promise<T[]> => {
        ensureInitialized();
        const out: T[] = [];
        for (const manager of managers) out.push(...(await ask(manager)));
        return out;
    };

    const searchEntries: CanonicalManager["searchEntries"] = (params) =>
        each(async (m) => ownAll(m, await m.searchEntries(params)));

    const firstThatDoes = async <T>(what: string, act: (manager: CanonicalManager) => Promise<T>): Promise<T> => {
        for (const manager of managers) {
            try {
                return await act(manager);
            } catch (e) {
                if (!isFcmError(e, "NOT_SUPPORTED")) throw e;
            }
        }
        return notSupported(what);
    };

    return {
        init: async () => {
            const packages: Record<string, PackageId> = {};
            for (const manager of managers) Object.assign(packages, await manager.init());
            initialized = true;
            return packages;
        },
        destroy: async () => {
            initialized = false;
            forgotten += 1;
            owner.clear();
            idOf.clear();
            for (const manager of managers) await manager.destroy();
        },
        flushCache: async () => {
            initialized = false;
            forgotten += 1;
            owner.clear();
            idOf.clear();
            for (const manager of managers) await manager.flushCache();
        },
        // Each manager removes what is its own to remove; the chain keeps nothing on disk.
        prune: async () => {
            const removed: string[] = [];
            for (const manager of managers) removed.push(...(await manager.prune()));
            return removed;
        },
        // Every part only grows, so the sum grows whenever one of them does — while it is a
        // number that can be told from the next one. A part that is not a count (NaN, a
        // fraction, a negative) or a sum past the exact integers is an error, not a revision
        // two states could share.
        revision: () => {
            let sum = forgotten;
            managers.forEach((manager, layer) => {
                const part = manager.revision();
                if (!Number.isSafeInteger(part) || part < 0) {
                    throw new FcmError(
                        "INVALID_CONFIG",
                        `chainManagers: the revision of manager ${layer} is ${String(part)} — it must be a whole number, 0 or more`,
                    );
                }
                sum += part;
            });
            if (!Number.isSafeInteger(sum)) {
                throw new FcmError(
                    "INVALID_CONFIG",
                    "chainManagers: the revisions of the chain add up past the exact integers",
                );
            }
            return sum;
        },
        packages: () => each((m) => m.packages()),
        addPackages: (...names) => firstThatDoes("addPackages", (m) => m.addPackages(...names)),
        addTgzPackage: (config) => firstThatDoes("addTgzPackage", (m) => m.addTgzPackage(config)),
        addLocalPackage: (config) => firstThatDoes("addLocalPackage", (m) => m.addLocalPackage(config)),
        resolveEntry,
        resolve: async (url, options) => read(await resolveEntry(url, options)),
        read,
        searchEntries,
        search: async (params) => Promise.all((await searchEntries(params)).map((e) => read(e))),
        smartSearch: (terms, filters) => each(async (m) => ownAll(m, await m.smartSearch(terms, filters))),
        // In the order of the chain, as each manager gives them — not sorted again.
        getSearchParametersForResource: (resourceType): Promise<SearchParameter[]> =>
            each((m) => m.getSearchParametersForResource(resourceType)),
        packageJson: async (name): Promise<PackageJson> => {
            ensureInitialized();
            for (const manager of managers) {
                try {
                    return await manager.packageJson(name);
                } catch (e) {
                    if (!isFcmError(e, "PACKAGE_NOT_FOUND")) throw e;
                }
            }
            throw new FcmError("PACKAGE_NOT_FOUND", `Package ${name} not found`);
        },
        report: () => managers.flatMap((m) => m.report()),
    };
}

/** What a resolver of your own needs to say: where a url is, and the resource behind it. */
export interface ResolverFunctions {
    /** The entry for a url; a url it does not have is `FcmError` `NOT_FOUND` (or `NO_MATCH`). */
    resolveEntry: CanonicalManager["resolveEntry"];
    /** The resource of an entry it gave. */
    read: CanonicalManager["read"];
    /** What it has, for searches; none when not given. */
    searchEntries?: CanonicalManager["searchEntries"];
    /**
     * A number that grows when its answers may have changed (`CanonicalManager.revision`): a
     * whole number, 0 or more, that never goes back and never repeats for another state — a
     * counter, not a clock or a hash. A chain adds the revisions of its managers up and
     * refuses one that is not such a number. Not given: its answers never change.
     */
    revision?: CanonicalManager["revision"];
}

/**
 * A canonical manager of your own, to put in a chain (`Config.resolvers`): it answers a url
 * and reads what it answered. It installs nothing and has no packages of its own.
 */
export function createResolver(functions: ResolverFunctions): CanonicalManager {
    const searchEntries: CanonicalManager["searchEntries"] = functions.searchEntries ?? (async () => []);
    return {
        init: async () => ({}),
        destroy: async () => {},
        flushCache: async () => {},
        prune: async () => [],
        revision: functions.revision ?? (() => 0),
        packages: async () => [],
        addPackages: async () => notSupported("addPackages"),
        addTgzPackage: async () => notSupported("addTgzPackage"),
        addLocalPackage: async () => notSupported("addLocalPackage"),
        resolveEntry: functions.resolveEntry,
        resolve: async (url, options) => functions.read(await functions.resolveEntry(url, options)),
        read: functions.read,
        searchEntries,
        search: async (params) => Promise.all((await searchEntries(params)).map((e) => functions.read(e))),
        smartSearch: async () => [],
        getSearchParametersForResource: async () => [],
        packageJson: async (name) => {
            throw new FcmError("PACKAGE_NOT_FOUND", `Package ${name} not found`);
        },
        report: () => [],
    };
}
