// Packages added later, the cache flushed, the working directory pruned.

import * as Path from "node:path";
import { flushCache as flushCacheFromDisk, pruneWorkingDir } from "../cache.js";
import { FcmError } from "../errors.js";
import { fileExists } from "../fs/index.js";
import type { LocalPackageConfig, PackageId, PackageJson, PackageName, TgzPackageConfig } from "../types/index.js";
import { keepArchive, packageOfTgz } from "./archives.js";
import { packageRefToPackageMeta, rebuildWithCurrentConfig } from "./build.js";
import { destroyNow, initNow, restoring } from "./lifecycle.js";
import type { LocalPackageEntry } from "./local-packages.js";
import { isAddressSpec, isPathSpec, normalizePackageSpec, parsePackageRef } from "./package-spec.js";
import { exclusive, settled } from "./queue.js";
import { adoptListedArchives, settleMoving } from "./sources.js";
import type { ManagerState } from "./state.js";
import { ensureInitialized } from "./state.js";

// A package added is a change of the index like an install of resolveMissing: one at a
// time, and who asks meanwhile waits for it (settled) instead of finding no index.
export const addPackages = (state: ManagerState, ...newPackages: string[]): Promise<Record<string, PackageId>> =>
    exclusive(state, () => restoring(state, () => addPackagesNow(state, ...newPackages)));

const addPackagesNow = async (state: ManagerState, ...newPackages: string[]): Promise<Record<string, PackageId>> => {
    if (newPackages.length === 0) return packageRefToPackageMeta(state);

    const normalized = newPackages.map(normalizePackageSpec);
    for (const pkg of normalized) {
        if (!state.packageSpecs.includes(pkg)) state.packageSpecs.push(pkg);
    }
    // An archive named again is read again, as addTgzPackage reads it — and an address or
    // a tag is asked again: what is added is what it is now.
    const again = new Set(normalized);
    await adoptListedArchives(state, again);
    await settleMoving(state, again);

    if (!state.initialized) return initNow(state);

    // The same list and the same bytes build nothing (IN_PLACE).
    await rebuildWithCurrentConfig(state);
    return packageRefToPackageMeta(state);
};

export const packageJson = async (state: ManagerState, packageName: PackageName): Promise<PackageJson> => {
    await settled(state);
    ensureInitialized(state);
    const pkg = state.cache.packages[packageName];
    if (!pkg) throw new FcmError("PACKAGE_NOT_FOUND", `Package ${packageName} not found`);
    return structuredClone(pkg.packageJson);
};

export const addTgzPackage = (state: ManagerState, config: TgzPackageConfig): Promise<PackageId> =>
    exclusive(state, () => restoring(state, () => addTgzPackageNow(state, config)));

// Without the queue: resolveMissing calls it from inside its own turn and undoes it itself.
export const addTgzPackageNow = async (state: ManagerState, config: TgzPackageConfig): Promise<PackageId> => {
    const archivePath = Path.resolve(config.archivePath);
    // Named by the archive itself; its bytes are kept as they are now, and the build installs
    // that copy, once, into the folder of the new list of packages.
    const { id, hash, bytes } = await packageOfTgz(archivePath);
    const kept = await keepArchive(state.workingDir, bytes, hash);

    state.pathPackageMeta.set(archivePath, id);
    state.archives.set(archivePath, { hash, kept });
    if (!state.packageSpecs.includes(archivePath)) {
        state.packageSpecs.push(archivePath);
    }

    await rebuildWithCurrentConfig(state);

    return { ...id };
};

export const addLocalPackage = (state: ManagerState, config: LocalPackageConfig): Promise<PackageId> =>
    exclusive(state, () => restoring(state, () => addLocalPackageNow(state, config)));

const addLocalPackageNow = async (state: ManagerState, config: LocalPackageConfig): Promise<PackageId> => {
    // A copy, the list of dependencies too: what the caller does to its config afterwards
    // does not change the packages of the manager.
    const normalizedConfig = {
        ...config,
        path: Path.resolve(config.path),
        ...(config.dependencies ? { dependencies: [...config.dependencies] } : {}),
    };
    // A dependency is installed by the package manager as it is named: a path there would be
    // files nothing keeps and no key names.
    const byPath = normalizedConfig.dependencies?.find((dependency) => isPathSpec(dependency.trim()));
    if (byPath !== undefined) {
        throw new FcmError(
            "INVALID_PACKAGE_REF",
            `A dependency of a local package is a package of the registry (name@version), not a path: ${byPath} — add an archive with addTgzPackage and a folder with addLocalPackage`,
        );
    }
    // Each of the others is an address or name@version — said now, before anything is
    // copied or installed, also when the dependencies are not installed at all.
    for (const dependency of normalizedConfig.dependencies ?? []) {
        const named = dependency.trim();
        if (!isAddressSpec(named)) parsePackageRef(named);
    }
    // Before the folder is copied: a missing folder is an install failure, not ENOENT.
    if (!(await fileExists(normalizedConfig.path))) {
        throw new FcmError("INSTALL_FAILED", `Local package folder not found: ${normalizedConfig.path}`);
    }

    // The build reads the folder: copies it, and installs the copy.
    const entry: LocalPackageEntry = { config: normalizedConfig };

    state.localPackages.set(normalizedConfig.path, entry);
    state.pathPackageMeta.set(normalizedConfig.path, {
        name: normalizedConfig.name,
        version: normalizedConfig.version,
    });
    // Its dependencies are named again with it: an address or a tag among them is asked.
    await settleMoving(state, new Set((normalizedConfig.dependencies ?? []).map((dependency) => dependency.trim())));

    await rebuildWithCurrentConfig(state);

    return { name: normalizedConfig.name, version: normalizedConfig.version };
};

// In the queue like every change: a flush in the middle of an install would take the
// folder from under it.
export const flushCache = (state: ManagerState): Promise<void> =>
    exclusive(state, async () => {
        await flushCacheFromDisk(state.workingDir);
        // "The catalog has nothing for this" is an answer kept too: a flush asks again. Not
        // in destroy — an install of resolveMissing rebuilds, and would forget in the middle.
        // maxInstalls is the limit of the manager and is not given back.
        state.missingKeys.clear();
        // What an address served and what a tag pointed at is forgotten with the records
        // (the file that holds it is removed with them): the next build asks again.
        for (const spec of Array.from(state.archives.keys()).filter(isAddressSpec)) {
            state.archives.delete(spec);
            state.pathPackageMeta.delete(spec);
        }
        state.tags.clear();
        if (state.initialized) destroyNow(state);
    });

// What this manager names is what stays: the record of the index in place, the copies of
// the archives and local folders of its list — and the packages of the list themselves,
// where they are (an archive that was fetched, a path that lies inside the directory).
// In the queue like every change: nothing of this manager is being built meanwhile.
export const prune = (state: ManagerState): Promise<string[]> =>
    exclusive(state, async () => {
        ensureInitialized(state);
        const live = new Set<string>();
        if (state.keyInPlace) live.add(Path.resolve(state.workingDir, state.keyInPlace));
        for (const { kept } of state.archives.values()) live.add(kept);
        for (const entry of state.localPackages.values()) {
            live.add(entry.config.path);
            if (entry.read) live.add(entry.read.kept);
        }
        // Every archive added or fetched is in the list by its path.
        for (const spec of state.packageSpecs) {
            if (isPathSpec(spec)) live.add(spec);
        }
        return pruneWorkingDir(state.workingDir, live);
    });
