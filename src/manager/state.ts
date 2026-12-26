// The state of one manager: what it was given, what it holds, what changes.

import { randomUUID } from "node:crypto";
import * as Path from "node:path";
import { createCacheRecord, registryWithSlash } from "../cache.js";
import { DEFAULT_REGISTRY, SEARCH_PARAMETERS_KEPT } from "../constants.js";
import { FcmError } from "../errors.js";
import { cacheOf, ownKeys } from "../kept.js";
import { checkedChoice } from "../pick.js";
import type { Config, PackageId, ReportEntry, SearchParameter } from "../types/index.js";
import type { LocalPackageEntry } from "./local-packages.js";
import { checkedPackageIndex, checkedPackageManager, patchesOf, refuseRemovedOptions } from "./options.js";
import { normalizePackageSpec } from "./package-spec.js";

// What one manager holds: its settings, the lists of what it was given, the index in place
// and the queue of its changes. Every function below that needs it takes it first.
export const createManagerState = (config: Config) => {
    // Where the manager works, as it was named when the manager was made: a relative path is
    // of the current folder of that moment, whatever the current folder is later.
    const workingDir = Path.resolve(config.workingDir);
    const packageSpecs = [...(config.packages ?? [])].map(normalizePackageSpec);
    // A misspelt mode is an error when the manager is made, not the default.
    const choiceSettings = checkedChoice(config.choice);
    refuseRemovedOptions(config);
    const packageIndexMode = checkedPackageIndex(config.packageIndex);
    const localPackages = new Map<string, LocalPackageEntry>();
    const pathPackageMeta = new Map<string, PackageId>();
    // The archives added (addTgzPackage, resolveMissing), by path — and the packages named by an
    // address, by that address: the hash of their bytes and where those bytes are kept. The
    // hash is part of the cache key — an archive replaced under the same path and added again
    // is another package set, built in a folder of its own. One replaced and not added again
    // changes nothing: the copy kept is what is installed.
    const archives = new Map<string, { hash: string; kept: string }>();
    // The tags of the registry the packages are named by, each as `name@tag` (`name` alone is
    // `name@latest`: one tag, however it is written): the version the tag pointed at when it
    // was asked. Part of the cache key, and what is installed.
    const tags = new Map<string, string>();
    // What was asked of the network and is not written down yet (settleMoving, noteWhatMoved).
    const unwritten = new Set<string>();
    const packageManager = checkedPackageManager(config.packageManager);

    // The default is for a registry that is not named. One named and empty is an error, not
    // the public registry taken without a word.
    let registry = DEFAULT_REGISTRY;
    if (config.registry !== undefined) {
        if (typeof config.registry !== "string" || config.registry.trim() === "") {
            throw new FcmError("INVALID_CONFIG", "Config.registry is empty — name a registry or leave it out");
        }
        registry = registryWithSlash(config.registry);
    }

    // The index. Never changed where it stands: a build fills a record of its own and puts it
    // in place whole, a drop puts an empty one — a build that fails leaves nothing behind.
    const cache = createCacheRecord();
    const initialized = false;
    // Grows each time the index is built or dropped — every change of what is answered goes
    // through one of the two (CanonicalManager.revision).
    const revision = 0;
    // What can be computed again from the index: kept in the cache (the one given or the
    // manager's own), under keys of this manager, and forgotten whenever the index changes.
    const searchParameters = cacheOf(config.cache, "CanonicalManager").namespace<SearchParameter[]>(
        "fcm.searchParameters",
        { max: SEARCH_PARAMETERS_KEPT },
    );
    const kept = ownKeys(randomUUID());

    // What the index in place said while it was built, and what reading from it has said
    // since. A build fills a list of its own: it is put in place with its index, never before.
    const reportEntries: ReportEntry[] = [];
    // The cache key of the index in place: its list of packages and their bytes.
    let keyInPlace: string | undefined;
    // What resolveMissing installed: kept across rebuilds (a new index has a new report).
    const fetchedEntries: ReportEntry[] = [];
    // A question resolveMissing could not answer (url + version + package + context): not asked again.
    const missingKeys = new Set<string>();
    const installsLeft = config.resolveMissing?.maxInstalls ?? 10;
    // The index changes one change at a time — init, destroy, flushCache, a package added, an
    // install of resolveMissing; readers wait while one runs.
    const mutation: Promise<void> = Promise.resolve();
    const mutating = 0;
    const effectivePatches = patchesOf(config);

    // What there is to say about a choice is said once for the index it was made over.
    const choiceSaid = new WeakMap<ReportEntry[], Set<string>>();

    return {
        config,
        workingDir,
        packageSpecs,
        choiceSettings,
        packageIndexMode,
        localPackages,
        pathPackageMeta,
        archives,
        tags,
        unwritten,
        packageManager,
        registry,
        cache,
        initialized,
        revision,
        searchParameters,
        kept,
        reportEntries,
        keyInPlace,
        fetchedEntries,
        missingKeys,
        installsLeft,
        mutation,
        mutating,
        effectivePatches,
        choiceSaid,
    };
};

export type ManagerState = ReturnType<typeof createManagerState>;

// At once, and a list being read meanwhile is not kept: it is of the index that was.
export const forgetComputed = (state: ManagerState): void => void state.searchParameters.deleteWhere(state.kept.mine);

export const ensureInitialized = (state: ManagerState): void => {
    if (!state.initialized) {
        throw new FcmError("NOT_INITIALIZED", "CanonicalManager not initialized. Call init() first.");
    }
};
