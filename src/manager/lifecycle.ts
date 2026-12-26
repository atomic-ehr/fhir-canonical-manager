// Init and destroy, and a change that is put back whole when it fails.

import type { ExtendedCache } from "../cache.js";
import { createCacheRecord } from "../cache.js";
import type { PackageId, PackageInfo, ReportEntry } from "../types/index.js";
import { build, IN_PLACE, packageRefToPackageMeta, put } from "./build.js";
import type { LocalPackageEntry } from "./local-packages.js";
import { exclusive, settled } from "./queue.js";
import { noteWhatMoved } from "./sources.js";
import type { ManagerState } from "./state.js";
import { ensureInitialized, forgetComputed } from "./state.js";

// Without the queue: for a change that is already in it.
export const initNow = async (state: ManagerState): Promise<Record<string, PackageId>> => {
    if (!state.initialized) {
        const built = await build(state);
        // Not initialized: there is no index in place for a build to be.
        if (built !== IN_PLACE) put(state, built);
        await noteWhatMoved(state);
    }
    return packageRefToPackageMeta(state);
};

export const init = (state: ManagerState): Promise<Record<string, PackageId>> =>
    exclusive(state, () => restoring(state, () => initNow(state)));

export const destroyNow = (state: ManagerState): void => {
    state.cache = createCacheRecord();
    state.keyInPlace = undefined;
    forgetComputed(state);
    // The report explains the index being torn down.
    state.reportEntries = [];
    state.initialized = false;
    state.revision += 1;
};

export const destroy = (state: ManagerState): Promise<void> => exclusive(state, async () => destroyNow(state));

export const getPackages = async (state: ManagerState): Promise<PackageId[]> => {
    await settled(state);
    ensureInitialized(state);
    return Object.values(state.cache.packages).map((p: PackageInfo) => ({ ...p.id }));
};

// Everything a change of the packages may change: the lists it adds to and the index in
// place with its report. The index is never changed where it stands, so keeping the
// object keeps the index.
type Standing = {
    specs: string[];
    metas: Map<string, PackageId>;
    archives: Map<string, { hash: string; kept: string }>;
    tags: Map<string, string>;
    locals: Map<string, LocalPackageEntry>;
    record: ExtendedCache;
    key: string | undefined;
    said: ReportEntry[];
    ready: boolean;
};

export const standing = (state: ManagerState): Standing => ({
    specs: [...state.packageSpecs],
    metas: new Map(state.pathPackageMeta),
    archives: new Map(state.archives),
    tags: new Map(state.tags),
    locals: new Map(Array.from(state.localPackages, ([path, entry]) => [path, { ...entry }])),
    record: state.cache,
    key: state.keyInPlace,
    said: state.reportEntries,
    ready: state.initialized,
});

// Nothing is built here, so nothing can fail: the lists are the ones before, and the index
// before is put back as it was — a new revision only when another one had taken its place.
export const putBack = (state: ManagerState, before: Standing): void => {
    state.packageSpecs.splice(0, state.packageSpecs.length, ...before.specs);
    state.pathPackageMeta.clear();
    for (const [key, meta] of before.metas) state.pathPackageMeta.set(key, meta);
    state.archives.clear();
    for (const [key, archive] of before.archives) state.archives.set(key, archive);
    state.tags.clear();
    for (const [key, version] of before.tags) state.tags.set(key, version);
    // What the change asked goes with it.
    state.unwritten.clear();
    state.localPackages.clear();
    for (const [key, entry] of before.locals) state.localPackages.set(key, entry);
    if (state.cache === before.record && state.initialized === before.ready) return;
    state.cache = before.record;
    state.keyInPlace = before.key;
    state.reportEntries = before.said;
    forgetComputed(state);
    state.initialized = before.ready;
    state.revision += 1;
};

// A change of the packages is whole or it is nothing: one that fails leaves the lists and
// the index as they were, and its error is the error thrown.
export const restoring = async <T>(state: ManagerState, change: () => Promise<T>): Promise<T> => {
    const before = standing(state);
    try {
        return await change();
    } catch (error) {
        putBack(state, before);
        throw error;
    }
};
