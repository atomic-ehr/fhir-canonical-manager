// The cache key and the build: an index made aside and put in place whole.

import * as Path from "node:path";
import type { ExtendedCache } from "../cache.js";
import {
    bare,
    cacheRecordPaths,
    calculatePackageLockHash,
    createCacheRecord,
    flushCache as flushCacheFromDisk,
    loadCacheRecordFromDisk,
    saveCacheRecordToDisk,
    settingsKeyPart,
} from "../cache.js";
import { FcmError } from "../errors.js";
import { ensureDir, fileExists } from "../fs/index.js";
import { installPackages, readPatchedPackageJson } from "../package.js";
import { loadPackagesIntoCache } from "../scanner/index.js";
import type { PackageId, PackageInfo, PackagePatch, PatchReportSink, ReportEntry } from "../types/index.js";
import { applyIndexEntryPatches } from "./index-patch.js";
import { ensureLocalPackagesPresent, installConfiguredLocalPackages, readLocalPackages } from "./local-packages.js";
import { isAddressSpec, isPathSpec, parsePackageRef } from "./package-spec.js";
import { adoptListedArchives, installSources, noteWhatMoved, settleMoving } from "./sources.js";
import type { ManagerState } from "./state.js";
import { ensureInitialized, forgetComputed } from "./state.js";

// An index that was built, what was said while it was built, and the cache key it is under.
type Built = { record: ExtendedCache; said: ReportEntry[]; key: string };

export const IN_PLACE = Symbol("the index in place");

const getCacheKeyPackages = (state: ManagerState) => {
    const localParts = Array.from(state.localPackages.values()).map((entry) => {
        if (!entry.read) {
            throw new FcmError("CACHE_FAILED", `The local package ${entry.config.path} was not read by a build`);
        }
        return entry.read.cacheKeyPart;
    });
    const archiveParts = Array.from(state.archives, ([path, { hash }]) => JSON.stringify({ type: "tgz", path, hash }));
    // What is installed and indexed depends on these as much as on the list: the same list
    // under another registry, another index mode or with the dependencies of the local
    // packages left out is another record. Patches are functions and are not here — a record
    // is checked against them when it is read (areCachedManifestsCurrent, the index patches
    // run per manager).
    const settings = settingsKeyPart({
        registry: state.registry,
        packageIndex: state.packageIndexMode,
        skipLocalDependencyInstall: state.config.skipLocalDependencyInstall === true,
    });
    const tagParts = Array.from(state.tags, ([tag, version]) => JSON.stringify({ type: "tag", tag, version }));
    return [...state.packageSpecs, ...localParts, ...archiveParts, ...tagParts, settings];
};

const areCachedPackagePathsPresent = async (packagesRecord: Record<string, PackageInfo>): Promise<boolean> => {
    const packageInfos = Object.values(packagesRecord);
    if (packageInfos.length === 0) return true;
    const checks = await Promise.all(
        packageInfos.map(async (pkg) => {
            if (!pkg.path) return true;
            return fileExists(pkg.path);
        }),
    );
    return checks.every(Boolean);
};

/** The cache key covers the package set, not the patches. A cached manifest that the current
 *  `packageJson` patches would change (e.g. an `ensureDependency` that adds a dependency) means
 *  the install walk and the scan ran under other patches, so the record cannot be reused. */
const areCachedManifestsCurrent = async (
    packagesRecord: Record<string, PackageInfo>,
    patches: PackagePatch[],
): Promise<boolean> => {
    const checks = await Promise.all(
        Object.values(packagesRecord).map(async (pkg) => {
            if (!pkg.path) return true;
            const current = await readPatchedPackageJson(pkg.path, patches, () => {});
            // A package whose package.json is gone is not the package the record was made of.
            return current !== undefined && JSON.stringify(current) === JSON.stringify(pkg.packageJson);
        }),
    );
    return checks.every(Boolean);
};

// The packages changed: the index over them is built beside the one in place and takes
// its place only when it is whole. A build that fails changes nothing.
export const rebuildWithCurrentConfig = async (state: ManagerState): Promise<void> => {
    const built = await build(state);
    if (built !== IN_PLACE) put(state, built);
    await noteWhatMoved(state);
};

export const packageRefToPackageMeta = async (state: ManagerState) => {
    ensureInitialized(state);

    const res: Record<string, PackageId> = {};

    const getMetaForRef = (pkgRef: string): PackageId | undefined => {
        if (state.pathPackageMeta.has(pkgRef)) {
            return state.pathPackageMeta.get(pkgRef);
        }

        // Not asked (a dependency that is not installed): nothing says what package it is.
        if (isAddressSpec(pkgRef) || isPathSpec(pkgRef)) return undefined;

        const parsed = parsePackageRef(pkgRef);
        const packageInfo = state.cache.packages[parsed.name];
        if (packageInfo) {
            return { name: packageInfo.id.name, version: packageInfo.id.version };
        }
        return parsed;
    };

    for (const pkgRef of state.packageSpecs) {
        const meta = getMetaForRef(pkgRef);
        if (meta) {
            res[pkgRef] = meta;
        }
    }

    for (const entry of state.localPackages.values()) {
        res[entry.config.path] = {
            name: entry.config.name,
            version: entry.config.version,
        };

        if (entry.config.dependencies) {
            for (const dependencyRef of entry.config.dependencies) {
                if (res[dependencyRef]) continue;
                const dependencyMeta = getMetaForRef(dependencyRef);
                if (dependencyMeta) {
                    res[dependencyRef] = dependencyMeta;
                }
            }
        }
    }

    // Copies: an id the caller changes is not the id the manager keeps.
    return Object.fromEntries(Object.entries(res).map(([ref, id]) => [ref, { ...id }]));
};

// An index over the packages as they are now, and what was said while it was built. Built
// beside the one in place: nothing of the manager is changed here. The list of packages is
// the cache key, so a list that changed is installed into a folder of its own — the files
// of the index in place are not touched.
// The same list, the same bytes as the index in place: that index is the index over them.
// Nothing is built — a build would install into the folder the index in place reads.
// What it adds to the lists (an archive named in the list) is taken back with them by the
// change it is part of.
export const build = async (state: ManagerState): Promise<Built | typeof IN_PLACE> => {
    const said: ReportEntry[] = [];
    const report: PatchReportSink = (entry) => {
        said.push(entry);
    };

    await adoptListedArchives(state);
    await settleMoving(state);
    await readLocalPackages(state);
    await ensureDir(state.workingDir);
    // dropCache: nothing kept on disk is loaded. Only a manager built from nothing removes
    // the records — under an index in place that would take away the files it reads; there
    // the record of the new list is not loaded and its folder is installed again.
    const dropCache = state.config.dropCache === true;
    if (dropCache && !state.initialized) {
        await flushCacheFromDisk(state.workingDir);
    }
    const { cacheKey, npmPackagePath } = cacheRecordPaths(
        state.workingDir,
        state.packageManager,
        getCacheKeyPackages(state),
    );
    if (state.initialized && cacheKey === state.keyInPlace) return IN_PLACE;

    const cachedData = dropCache ? undefined : await loadCacheRecordFromDisk(state.workingDir, cacheKey);
    const nodeModulesPath = Path.join(npmPackagePath, "node_modules");
    const hasInstalledPackages = await fileExists(nodeModulesPath);

    let isCacheValid = false;

    if (cachedData !== undefined && hasInstalledPackages) {
        const cacheKeyMatches = cachedData.cacheKey === cacheKey;

        // The lock file the record was written beside, or none (nothing was installed by the
        // package manager: local folders only). One that appeared or went since is a folder
        // the record does not describe.
        const currentLockHash = await calculatePackageLockHash(npmPackagePath);
        const lockHashMatches = currentLockHash === cachedData.packageLockHash;

        const cachedPackagesPresent = await areCachedPackagePathsPresent(cachedData.packages);

        const localPackagesPresent = await ensureLocalPackagesPresent(state, npmPackagePath);

        const cachedManifestsCurrent =
            cachedPackagesPresent &&
            (await areCachedManifestsCurrent(cachedData.packages, state.effectivePatches.packageJson));

        isCacheValid =
            cacheKeyMatches &&
            lockHashMatches &&
            cachedPackagesPresent &&
            localPackagesPresent &&
            cachedManifestsCurrent;
    }

    const next = createCacheRecord();
    if (isCacheValid && cachedData) {
        next.entries = bare(cachedData.entries);
        next.packages = bare(cachedData.packages);
        Object.entries(cachedData.references).forEach(([id, metadata]) => {
            next.referenceManager.set(id, metadata);
        });
    } else {
        await installPackages(
            await installSources(state, npmPackagePath),
            npmPackagePath,
            state.packageManager,
            state.registry,
            {
                patches: state.effectivePatches.packageJson,
                report,
            },
        );
        await installConfiguredLocalPackages(state, npmPackagePath, report);
        // A manager with no packages yet (resolveMissing fills it) has nothing installed.
        await ensureDir(nodeModulesPath);
        await loadPackagesIntoCache(next, npmPackagePath, {
            packageIndexMode: state.packageIndexMode,
            patches: state.effectivePatches,
            report,
        });
        await saveCacheRecordToDisk(next, state.workingDir, state.packageManager, getCacheKeyPackages(state));
    }

    applyIndexEntryPatches(next, state.effectivePatches.indexEntry, report);
    return { record: next, said, key: cacheKey };
};

// In one step, with nothing awaited in between: the index, its report, that it is there,
// its number.
export const put = (state: ManagerState, built: Built): void => {
    state.cache = built.record;
    state.reportEntries = built.said;
    state.keyInPlace = built.key;
    forgetComputed(state);
    state.initialized = true;
    state.revision += 1;
};
