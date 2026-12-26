/**
 * Main CanonicalManager implementation
 */

import { createHash, randomUUID } from "node:crypto";
import * as afs from "node:fs/promises";
import * as Path from "node:path";
import { gunzipSync } from "node:zlib";
import {
    ARCHIVES_DIR,
    bare,
    cacheRecordPaths,
    calculatePackageLockHash,
    createCacheRecord,
    type ExtendedCache,
    FETCHED_DIR,
    flushCache as flushCacheFromDisk,
    LOCALS_DIR,
    loadCacheRecordFromDisk,
    pruneWorkingDir,
    registryWithSlash,
    saveCacheRecordToDisk,
    settingsKeyPart,
} from "../cache.js";
import { chainManagers } from "../chain.js";
import { DEFAULT_REGISTRY, SEARCH_PARAMETERS_KEPT } from "../constants.js";
import { FcmError, isMissingFile } from "../errors.js";
import { ensureDir, fileExists } from "../fs/index.js";
import { cacheOf, ownKeys } from "../kept.js";
import { installLocalFolder } from "../local.js";
import { createMemoryManager, MEMORY_PACKAGE, memoryResourceList } from "../memory.js";
import {
    archiveOfAddress,
    bytesOfAddress,
    namedAddress,
    noteAddress,
    noteTag,
    versionOfTag,
    versionOfTagNoted,
} from "../moving.js";
import { detectPackageManager, installPackages, PACKAGE_MANAGERS, readPatchedPackageJson } from "../package.js";
import { applyPatches } from "../patches.js";
import {
    type Choice,
    checkedChoice,
    dependencyClosure,
    type OrderOf,
    type Packages,
    pickEntry,
    rankCandidates,
    settleChoice,
} from "../pick.js";
import { loadPackagesIntoCache } from "../scanner/index.js";
import { filterBySmartSearch } from "../search/index.js";
import type {
    CanonicalManager,
    Config,
    IndexEntry,
    LocalPackageConfig,
    PackageId,
    PackageIndexMode,
    PackageInfo,
    PackageJson,
    PackageManager,
    PackageName,
    PackagePatch,
    Patches,
    PatchReportSink,
    Reference,
    ReportEntry,
    Resource,
    SearchParameter,
    SourceContext,
    TgzPackageConfig,
} from "../types/index.js";
import { applyIndexEntryPatches } from "./index-patch.js";
import {
    isAddressSpec,
    isPathSpec,
    isSpecificationPackage,
    normalizePackageSpec,
    parsePackageRef,
    tagOf,
} from "./package-spec.js";

/** What a manager does with the `.index.json` a package ships when `Config.packageIndex` is left out. */
export const DEFAULT_PACKAGE_INDEX: PackageIndexMode = "use";

const PACKAGE_INDEX_MODES: ReadonlySet<string> = new Set<PackageIndexMode>(["use", "recover", "regenerate"]);

/** Options a manager had and has no more, each with what is given instead of it. */
const REMOVED_OPTIONS: Record<string, string> = {
    preprocessPackage: "give `patches` — `packageJson` and `fhirResource` handlers",
    ignorePackageIndex: 'give `packageIndex` — "regenerate" where it was true, "use" where it was false',
};

/** INVALID_CONFIG for an option that was removed: it is not dropped without a word. */
const refuseRemovedOptions = (config: Config): void => {
    for (const [option, instead] of Object.entries(REMOVED_OPTIONS)) {
        if ((config as unknown as Record<string, unknown>)[option] !== undefined) {
            throw new FcmError("INVALID_CONFIG", `Config.${option} was removed: ${instead}`);
        }
    }
};

/** `Config.packageIndex` as it is used, or INVALID_CONFIG: a misspelt mode is not the default. */
const checkedPackageIndex = (given: PackageIndexMode | undefined): PackageIndexMode => {
    const mode = given === undefined ? DEFAULT_PACKAGE_INDEX : given;
    if (!PACKAGE_INDEX_MODES.has(mode)) {
        throw new FcmError(
            "INVALID_CONFIG",
            `packageIndex is "use", "recover" or "regenerate", not ${JSON.stringify(mode)}`,
        );
    }
    return mode;
};

/** `Config.packageManager` as it is used — the one named, or the first that is installed —
 *  or an error: a name that is not an installer is not looked for another one instead. */
const checkedPackageManager = (given: PackageManager | undefined): PackageManager => {
    if (given !== undefined && !PACKAGE_MANAGERS.includes(given)) {
        throw new FcmError("INVALID_CONFIG", `packageManager is "bun" or "npm", not ${JSON.stringify(given)}`);
    }
    const packageManager = given ?? detectPackageManager();
    if (!packageManager) {
        throw new FcmError(
            "NO_PACKAGE_MANAGER",
            "No package manager found. Please install bun or npm, or set Config.packageManager.",
        );
    }
    return packageManager;
};

/** A diagnostics sink plus the backing entries array exposed via `report()`. */
type CatalogEntry = { name: string; version: string; fhirVersion?: string; url?: string };

const majorMinor = (v: string): string => v.split(".").slice(0, 2).join(".");

// The package.json inside a .tgz, read without installing it; undefined when it is not a package.
const MAX_UNPACKED = 512 * 1024 * 1024;
/**
 * Where the checked bytes of a downloaded package are kept: `<name>-<version>-<digest>.tgz`,
 * the digest that of the bytes, so what is installed is exactly what was checked. A file
 * with the same bytes is used again (`fileBefore`); one with other bytes under that name is
 * neither read nor overwritten — the next free `-1`, `-2` … name is taken.
 */
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const placeArchive = async (
    dir: string,
    candidate: { name: string; version: string },
    bytes: Uint8Array,
): Promise<{ archivePath: string; fileBefore: boolean }> => {
    const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    for (let n = 0; ; n++) {
        const name = `${candidate.name}-${candidate.version}-${digest}${n ? `-${n}` : ""}.tgz`;
        const archivePath = Path.resolve(Path.join(dir, name));
        // Only "no such file" means the name is free; a file that cannot be read is an error.
        const existing = await afs.readFile(archivePath).catch((error: unknown) => {
            if (isMissingFile(error)) return undefined;
            throw new FcmError("IO_FAILED", `Cannot read ${archivePath}`, { cause: error });
        });
        if (!existing) {
            await afs.writeFile(archivePath, bytes);
            return { archivePath, fileBefore: false };
        }
        if (Buffer.from(existing).equals(Buffer.from(bytes))) return { archivePath, fileBefore: true };
    }
};

const packageJsonOfTgz = (bytes: Uint8Array): Record<string, unknown> | undefined => {
    let tar: Uint8Array;
    try {
        tar = new Uint8Array(gunzipSync(bytes, { maxOutputLength: MAX_UNPACKED }));
    } catch {
        return undefined;
    }
    const dec = new TextDecoder();
    const field = (at: number, length: number): string => {
        const raw = tar.subarray(at, at + length);
        const end = raw.indexOf(0);
        return dec.decode(end < 0 ? raw : raw.subarray(0, end));
    };
    let offset = 0;
    let longName: string | undefined;
    while (offset + 512 <= tar.length) {
        if (tar.subarray(offset, offset + 512).every((b) => b === 0)) break;
        const sizeText = field(offset + 124, 12).trim();
        if (!/^[0-7]+$/.test(sizeText)) return undefined;
        const size = Number.parseInt(sizeText, 8);
        const start = offset + 512;
        if (!Number.isSafeInteger(size) || size < 0 || start + size > tar.length) return undefined;
        const type = String.fromCharCode(tar[offset + 156] ?? 0);
        let name = field(offset, 100);
        if (field(offset + 257, 5) === "ustar") {
            const prefix = field(offset + 345, 155);
            if (prefix) name = `${prefix}/${name}`;
        }
        if (longName !== undefined) {
            name = longName;
            longName = undefined;
        }
        const data = tar.subarray(start, start + size);
        if (type === "L") {
            longName = dec.decode(data).replace(/\0+$/, "");
        } else if ((type === "0" || type === "\0") && name === "package/package.json") {
            try {
                const json = JSON.parse(dec.decode(data));
                return json && typeof json === "object" && !Array.isArray(json) ? json : undefined;
            } catch {
                return undefined;
            }
        }
        offset = start + Math.ceil(size / 512) * 512;
    }
    return undefined;
};

// The package an archive is, and what its bytes are: read from the archive itself. Nothing is
// installed to learn it — an install into the folder of the index in place would change the
// files that index stands on.
const packageOfTgz = async (archivePath: string): Promise<{ id: PackageId; hash: string; bytes: Uint8Array }> => {
    let bytes: Uint8Array;
    try {
        bytes = await afs.readFile(archivePath);
    } catch (error) {
        if (isMissingFile(error)) throw new FcmError("INSTALL_FAILED", `TGZ archive not found: ${archivePath}`);
        throw new FcmError("INSTALL_FAILED", `TGZ archive cannot be read: ${archivePath}`, { cause: error });
    }
    return { ...packageOfBytes(bytes, archivePath), bytes };
};

// `from` is how the error names the archive: its path, or its address without who asks.
const packageOfBytes = (bytes: Uint8Array, from: string): { id: PackageId; hash: string } => {
    const pkg = packageJsonOfTgz(bytes);
    if (!pkg || typeof pkg.name !== "string" || typeof pkg.version !== "string") {
        throw new FcmError(
            "INSTALL_FAILED",
            `Not a package archive (no package/package.json with a name and a version): ${from}`,
        );
    }
    return {
        id: { name: pkg.name, version: pkg.version },
        hash: createHash("sha256").update(bytes).digest("hex"),
    };
};

// The bytes of an archive that was added, kept under their digest. A build installs this copy
// and never the file at the path: that file may be replaced after it was added, and what is
// installed under a cache key must be the bytes the key names.
const keepArchive = async (workingDir: string, bytes: Uint8Array, hash: string): Promise<string> => {
    const dir = Path.resolve(workingDir, ARCHIVES_DIR);
    const kept = Path.join(dir, `${hash}.tgz`);
    await ensureDir(dir);
    const existing = await afs.readFile(kept).catch((error: unknown) => {
        if (isMissingFile(error)) return undefined;
        throw new FcmError("IO_FAILED", `Cannot read ${kept}`, { cause: error });
    });
    if (existing && createHash("sha256").update(existing).digest("hex") === hash) return kept;
    // Whole or not at all: a temp file beside it, then renamed.
    const temp = `${kept}.${process.pid}.${randomUUID()}.tmp`;
    await afs.writeFile(temp, bytes);
    await afs.rename(temp, kept);
    return kept;
};

/** `Config.patches` with every phase there: the lists as given, a phase left out is empty. */
const patchesOf = (config: Config): Patches => ({
    packageJson: [...(config.patches?.packageJson ?? [])],
    indexEntry: [...(config.patches?.indexEntry ?? [])],
    fhirResource: [...(config.patches?.fhirResource ?? [])],
});

interface LocalPackageEntry {
    config: LocalPackageConfig & { path: string };
    /** The folder as a build read it: where its copy is kept, and the part of the cache key that names it. */
    read?: { kept: string; cacheKeyPart: string };
}

// Not of the package: neither copied nor hashed.
const NOT_OF_A_LOCAL_PACKAGE: ReadonlySet<string> = new Set(["node_modules", ".git"]);

// The digest of a folder: every file and folder in it, by its path inside it and its bytes.
const hashTree = async (root: string): Promise<string> => {
    const hash = createHash("sha256");
    const walk = async (dir: string, inside: string): Promise<void> => {
        const entries = await afs.readdir(dir, { withFileTypes: true });
        // By code unit, not by locale: the digest is the same on every machine.
        entries.sort((a, b) => {
            if (a.name === b.name) return 0;
            return a.name < b.name ? -1 : 1;
        });
        for (const entry of entries) {
            const name = inside ? `${inside}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                hash.update(`dir:${name}\0`);
                await walk(Path.join(dir, entry.name), name);
            } else if (entry.isFile()) {
                const content = await afs.readFile(Path.join(dir, entry.name));
                hash.update(`file:${name}\0${content.length}\0`);
                hash.update(content);
            }
        }
    };
    await walk(root, "");
    return hash.digest("hex");
};

// The files of a local folder as they are now, kept under their digest. The folder is copied
// first and the copy is what is hashed: the key names the very bytes a build installs, whatever
// happens to the folder while it is read or afterwards. Links are followed — the copy holds
// files and folders only, and all of it is hashed.
const keepLocal = async (workingDir: string, source: string): Promise<{ hash: string; kept: string }> => {
    const dir = Path.resolve(workingDir, LOCALS_DIR);
    await ensureDir(dir);
    const temp = Path.join(dir, `.${process.pid}.${randomUUID()}.tmp`);
    try {
        await afs.cp(source, temp, {
            recursive: true,
            dereference: true,
            filter: (from) => from === source || !NOT_OF_A_LOCAL_PACKAGE.has(Path.basename(from)),
        });
        const hash = await hashTree(temp);
        const kept = Path.join(dir, hash);
        // A copy already there under this digest is kept only while it is those files still.
        const there = await hashTree(kept).catch((error: unknown) => {
            if (isMissingFile(error)) return undefined;
            throw new FcmError("IO_FAILED", `Cannot read ${kept}`, { cause: error });
        });
        if (there === hash) return { hash, kept };
        await afs.rm(kept, { recursive: true, force: true });
        await afs.rename(temp, kept);
        return { hash, kept };
    } catch (error) {
        if (error instanceof FcmError) throw error;
        throw new FcmError("INSTALL_FAILED", `Cannot copy the local package folder ${source}`, { cause: error });
    } finally {
        await afs.rm(temp, { recursive: true, force: true });
    }
};

const localCacheKeyPart = (config: LocalPackageConfig & { path: string }, sourceHash: string): string =>
    JSON.stringify({
        type: "local",
        name: config.name,
        version: config.version,
        path: config.path,
        // In the order given: it is the order they are installed in, and the first version of
        // a package reached is the one installed.
        dependencies: config.dependencies ?? [],
        sourceHash,
    });

// An index that was built, what was said while it was built, and the cache key it is under.
type Built = { record: ExtendedCache; said: ReportEntry[]; key: string };
const IN_PLACE = Symbol("the index in place");

// What one manager holds: its settings, the lists of what it was given, the index in place
// and the queue of its changes. Every function below that needs it takes it first.
const createManagerState = (config: Config) => {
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

type ManagerState = ReturnType<typeof createManagerState>;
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
const localPackageTargetPath = (packageName: PackageName, npmPackagePath: string): string => {
    const segments = packageName.startsWith("@") ? packageName.split("/") : [packageName];
    return Path.join(npmPackagePath, "node_modules", ...segments);
};
const ensureLocalPackagesPresent = async (state: ManagerState, npmPackagePath: string): Promise<boolean> => {
    if (state.localPackages.size === 0) return true;
    for (const entry of state.localPackages.values()) {
        const targetPath = localPackageTargetPath(entry.config.name, npmPackagePath);
        if (!(await fileExists(targetPath))) {
            return false;
        }
    }
    return true;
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
// At once, and a list being read meanwhile is not kept: it is of the index that was.
const forgetComputed = (state: ManagerState): void => void state.searchParameters.deleteWhere(state.kept.mine);
const failedFetch = (
    state: ManagerState,
    url: string,
    pkg: { name: string; version: string } | undefined,
    reason: string,
): void => {
    state.fetchedEntries.push({ kind: "fetch-failed", url, ...(pkg ? { package: pkg } : {}), reason });
};
const settled = async (state: ManagerState): Promise<void> => {
    while (state.mutating > 0) await state.mutation;
};
const exclusive = <T>(state: ManagerState, work: () => Promise<T>): Promise<T> => {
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

const installConfiguredLocalPackages = async (
    state: ManagerState,
    npmPackagePath: string,
    report: PatchReportSink,
): Promise<void> => {
    const skipDependencyInstall = state.config.skipLocalDependencyInstall === true;
    for (const entry of state.localPackages.values()) {
        if (!entry.read) {
            throw new FcmError("CACHE_FAILED", `The local package ${entry.config.path} was not read by a build`);
        }
        await installLocalFolder({ ...entry.config, path: entry.read.kept }, npmPackagePath);
        if (!skipDependencyInstall && entry.config.dependencies && entry.config.dependencies.length > 0) {
            const sources = await Promise.all(
                entry.config.dependencies.map((dependency) => sourceOf(state, dependency.trim(), npmPackagePath)),
            );
            await installPackages(sources, npmPackagePath, state.packageManager, state.registry, {
                patches: state.effectivePatches.packageJson,
                report,
            });
        }
    }
};

// A local folder is a folder someone edits: each build reads it again. It is copied, and the
// copy is what is hashed and what is installed — the key names the files of the index.
const readLocalPackages = async (state: ManagerState): Promise<void> => {
    for (const entry of state.localPackages.values()) {
        const { hash, kept } = await keepLocal(state.workingDir, entry.config.path);
        entry.read = { kept, cacheKeyPart: localCacheKeyPart(entry.config, hash) };
    }
};

const ensureInitialized = (state: ManagerState): void => {
    if (!state.initialized) {
        throw new FcmError("NOT_INITIALIZED", "CanonicalManager not initialized. Call init() first.");
    }
};

// The packages changed: the index over them is built beside the one in place and takes
// its place only when it is whole. A build that fails changes nothing.
const rebuildWithCurrentConfig = async (state: ManagerState): Promise<void> => {
    const built = await build(state);
    if (built !== IN_PLACE) put(state, built);
    await noteWhatMoved(state);
};

// What is installed for a package as it is named: for an archive, the copy kept when it
// was added — and only while it is those bytes still. A copy that is gone (the working
// directory was emptied) is taken again from the path while the file there is the same
// bytes; other bytes there are another archive, and that one has to be added. A package
// named by an address is the copy kept of what the address served — the address is not
// asked here; one named by a tag is the version the tag pointed at.
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const readOrMissing = (file: string): Promise<Uint8Array | undefined> =>
    afs.readFile(file).catch((error: unknown) => {
        if (isMissingFile(error)) return undefined;
        throw new FcmError("IO_FAILED", `Cannot read ${file}`, { cause: error });
    });
// The copy is named to the installer by its path from the folder it installs into: that
// path is the same whatever the working directory is called (a space in it, say).
const fromInstallFolder = (npmPackagePath: string, kept: string): string =>
    Path.relative(npmPackagePath, kept).split(Path.sep).join("/");
// The tag a package is named by, and how the manager names that tag. A path and an address
// are not names of the registry.
const tagIn = (spec: string): { name: string; tag: string; named: string } | undefined => {
    const tag = isPathSpec(spec) || isAddressSpec(spec) ? undefined : tagOf(spec);
    return tag && { ...tag, named: `${tag.name}@${tag.tag}` };
};
const sourceOf = async (state: ManagerState, spec: string, npmPackagePath: string): Promise<string> => {
    const tag = tagIn(spec);
    const version = tag && state.tags.get(tag.named);
    if (tag && version !== undefined) return `${tag.name}@${version}`;
    const archive = state.archives.get(spec);
    if (!archive) return spec;
    const kept = await readOrMissing(archive.kept);
    if (kept && sha256(kept) === archive.hash) return fromInstallFolder(npmPackagePath, archive.kept);
    if (isAddressSpec(spec)) {
        throw new FcmError(
            "INSTALL_FAILED",
            `The copy kept of what ${namedAddress(spec)} served is ${kept ? "changed" : "missing"} (${archive.kept}): add the package again`,
        );
    }
    const live = await readOrMissing(spec);
    if (live && sha256(live) === archive.hash) {
        return fromInstallFolder(npmPackagePath, await keepArchive(state.workingDir, live, archive.hash));
    }
    throw new FcmError(
        "INSTALL_FAILED",
        `The copy kept of the archive ${spec} is ${kept ? "changed" : "missing"} (${archive.kept}) and the file at the path is not those bytes: add the archive again`,
    );
};
const installSources = (state: ManagerState, npmPackagePath: string): Promise<string[]> =>
    Promise.all(state.packageSpecs.map((spec) => sourceOf(state, spec, npmPackagePath)));

// A path to an archive in the list of packages (Config.packages, addPackages) is an archive
// added: named by its manifest, its bytes kept and part of the cache key. A folder, or a
// path with nothing at it, is left to the installer. One named `again` (addPackages) is
// read again: replaced under its path, it is another package set.
const adoptListedArchives = async (state: ManagerState, again?: ReadonlySet<string>): Promise<void> => {
    for (const spec of state.packageSpecs) {
        if (!isPathSpec(spec)) continue;
        const known = state.archives.has(spec);
        if (known && !again?.has(spec)) continue;
        const stat = known
            ? undefined
            : await afs.stat(spec).catch((error: unknown) => {
                  if (isMissingFile(error)) return undefined;
                  throw new FcmError("IO_FAILED", `Cannot read ${spec}`, { cause: error });
              });
        // An archive already added and named again has to be there to be read.
        if (!known && !stat?.isFile()) continue;
        const { id, hash, bytes } = await packageOfTgz(spec);
        state.pathPackageMeta.set(spec, id);
        state.archives.set(spec, { hash, kept: await keepArchive(state.workingDir, bytes, hash) });
    }
};
// The dependencies of the local packages that are installed, as the installer is given them.
const dependenciesInstalled = (state: ManagerState): string[] =>
    state.config.skipLocalDependencyInstall === true
        ? []
        : Array.from(state.localPackages.values()).flatMap((entry) =>
              (entry.config.dependencies ?? []).map((dependency) => dependency.trim()),
          );

// A name that moves — an address, a tag of the registry — is asked once: what it was then
// is what the cache key names and what is installed, and it is written down in the working
// directory when the index over it is in place (noteWhatMoved), so a later manager builds
// the same list without asking. One named `again` (addPackages, addLocalPackage) is asked
// again. A name of the registry that is not a package reference is an error here, before
// a folder is made for the list.
const settleMoving = async (state: ManagerState, again?: ReadonlySet<string>): Promise<void> => {
    // dropCache: nothing kept on disk is loaded.
    const noted = <T>(read: () => Promise<T | undefined>): Promise<T | undefined> =>
        state.config.dropCache === true ? Promise.resolve(undefined) : read();
    const named = new Set([...state.packageSpecs, ...dependenciesInstalled(state)]);
    const tagsNamed = new Map<string, { name: string; tag: string; anew: boolean }>();
    for (const spec of named) {
        const tag = tagIn(spec);
        if (!tag) continue;
        const anew = again?.has(spec) === true || tagsNamed.get(tag.named)?.anew === true;
        tagsNamed.set(tag.named, { name: tag.name, tag: tag.tag, anew });
    }
    // What is not named any more (a local package added again with other dependencies) is
    // not part of the key: the same list is the same record, whatever was named before.
    for (const tag of state.tags.keys()) {
        if (!tagsNamed.has(tag)) state.tags.delete(tag);
    }
    for (const spec of Array.from(state.archives.keys()).filter(isAddressSpec)) {
        if (named.has(spec)) continue;
        state.archives.delete(spec);
        state.pathPackageMeta.delete(spec);
    }
    for (const spec of named) {
        if (!isAddressSpec(spec)) continue;
        const anew = again?.has(spec) === true;
        if (state.archives.has(spec) && !anew) continue;
        const before = anew ? undefined : await noted(() => archiveOfAddress(state.workingDir, spec));
        if (before !== undefined) {
            const kept = Path.resolve(state.workingDir, ARCHIVES_DIR, `${before}.tgz`);
            const bytes = await readOrMissing(kept);
            // Only while the copy is there and is those bytes; else the address is asked.
            if (bytes && sha256(bytes) === before) {
                state.pathPackageMeta.set(spec, packageOfBytes(bytes, kept).id);
                state.archives.set(spec, { hash: before, kept });
                continue;
            }
        }
        const bytes = await bytesOfAddress(spec);
        const { id, hash } = packageOfBytes(bytes, namedAddress(spec));
        state.pathPackageMeta.set(spec, id);
        state.archives.set(spec, { hash, kept: await keepArchive(state.workingDir, bytes, hash) });
        state.unwritten.add(spec);
    }
    // A tag is one, however many times and however it is named (`name`, `name@latest`):
    // named again in one place, it is another version in every place.
    for (const [tagNamed, { name, tag, anew }] of tagsNamed) {
        if (state.tags.has(tagNamed) && !anew) continue;
        const before = anew
            ? undefined
            : await noted(() => versionOfTagNoted(state.workingDir, state.registry, name, tag));
        if (before === undefined) state.unwritten.add(tagNamed);
        state.tags.set(tagNamed, before ?? (await versionOfTag(state.registry, name, tag)));
    }
};
// Only what this change asked, and only after the index over it is in place: a build that
// failed writes nothing down, and what another manager over this directory asked since is
// not written over by what this one has had all along. An answer is a file of its own.
const noteWhatMoved = async (state: ManagerState): Promise<void> => {
    for (const asked of state.unwritten) {
        const archive = state.archives.get(asked);
        const version = state.tags.get(asked);
        if (archive) await noteAddress(state.workingDir, asked, archive.hash);
        const tag = version === undefined ? undefined : tagIn(asked);
        if (tag && version !== undefined) await noteTag(state.workingDir, state.registry, tag.name, tag.tag, version);
        state.unwritten.delete(asked);
    }
};
const packageRefToPackageMeta = async (state: ManagerState) => {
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
const build = async (state: ManagerState): Promise<Built | typeof IN_PLACE> => {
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
const put = (state: ManagerState, built: Built): void => {
    state.cache = built.record;
    state.reportEntries = built.said;
    state.keyInPlace = built.key;
    forgetComputed(state);
    state.initialized = true;
    state.revision += 1;
};

// Without the queue: for a change that is already in it.
const initNow = async (state: ManagerState): Promise<Record<string, PackageId>> => {
    if (!state.initialized) {
        const built = await build(state);
        // Not initialized: there is no index in place for a build to be.
        if (built !== IN_PLACE) put(state, built);
        await noteWhatMoved(state);
    }
    return packageRefToPackageMeta(state);
};
const init = (state: ManagerState): Promise<Record<string, PackageId>> =>
    exclusive(state, () => restoring(state, () => initNow(state)));

const destroyNow = (state: ManagerState): void => {
    state.cache = createCacheRecord();
    state.keyInPlace = undefined;
    forgetComputed(state);
    // The report explains the index being torn down.
    state.reportEntries = [];
    state.initialized = false;
    state.revision += 1;
};
const destroy = (state: ManagerState): Promise<void> => exclusive(state, async () => destroyNow(state));

const getPackages = async (state: ManagerState): Promise<PackageId[]> => {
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
const standing = (state: ManagerState): Standing => ({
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
const putBack = (state: ManagerState, before: Standing): void => {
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
const restoring = async <T>(state: ManagerState, change: () => Promise<T>): Promise<T> => {
    const before = standing(state);
    try {
        return await change();
    } catch (error) {
        putBack(state, before);
        throw error;
    }
};

// A package added is a change of the index like an install of resolveMissing: one at a
// time, and who asks meanwhile waits for it (settled) instead of finding no index.
const addPackages = (state: ManagerState, ...newPackages: string[]): Promise<Record<string, PackageId>> =>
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

type LookupOptions = { package?: string; version?: string; sourceContext?: SourceContext };

// The index alone, with the filters of the question; nothing is installed here. One rule
// for every manager (pick.ts; README, "Which entry answers"): a version asked for, else
// the package of the reference, else everything it depends on, else everything loaded —
// and among those the most recent version of the resource.
// The index holds one version of a package. The package a reference is written in must
// be that very version (another version's manifest would choose for it); a dependency edge
// may be answered by the version the index holds.
const packagesHeld = (state: ManagerState): Packages => ({
    dependenciesOf: (pkg) => {
        const info = state.cache.packages[pkg.name];
        if (!info || info.id.version !== pkg.version) return undefined;
        return (info.packageJson?.dependencies as Record<string, string> | undefined) ?? {};
    },
    versionsOf: (name) => {
        const info = state.cache.packages[name];
        return info ? [info.id.version] : [];
    },
});
// Where a package stands in the list its user wrote — what decides between two packages
// that hold the same version of a url. A package that is there only as a dependency comes
// after every package of the list.
const nameOfSpec = (state: ManagerState, spec: string): string | undefined => {
    const known = state.pathPackageMeta.get(spec)?.name;
    if (known || isPathSpec(spec) || isAddressSpec(spec)) return known;
    return parsePackageRef(spec).name;
};
const listedOrder = (state: ManagerState): OrderOf => {
    let names: (string | undefined)[] | undefined;
    return (pkg) => {
        if (!pkg) return Number.MAX_SAFE_INTEGER;
        names ??= [
            ...state.packageSpecs.map((spec) => nameOfSpec(state, spec)),
            ...Array.from(state.localPackages.values(), (e) => e.config.name),
        ];
        const at = names.indexOf(pkg.name);
        return at < 0 ? Number.MAX_SAFE_INTEGER : at;
    };
};
const choose = (state: ManagerState, canonicalUrl: string, options?: LookupOptions): Choice | undefined =>
    pickEntry(state.cache.entries[canonicalUrl] || [], options, packagesHeld(state), listedOrder(state));

const lookupEntry = async (
    state: ManagerState,
    canonicalUrl: string,
    options?: LookupOptions,
): Promise<IndexEntry | undefined> => choose(state, canonicalUrl, options)?.entry;
const sayOnce = (state: ManagerState, report: ReportEntry[], entry: ReportEntry): void => {
    const said = state.choiceSaid.get(report) ?? new Set<string>();
    state.choiceSaid.set(report, said);
    const key = JSON.stringify(entry);
    if (said.has(key)) return;
    said.add(key);
    report.push(entry);
};

// What is answered is a copy: the index is changed by a build only, never by who asked.
const entryCopy = (entry: IndexEntry): IndexEntry => ({
    ...entry,
    ...(entry.package ? { package: { ...entry.package } } : {}),
});

// The entry that answers, with the index it is an entry of and the report of that index:
// who reads the entry reads it from that index, not from one put meanwhile.
const chosen = async (
    state: ManagerState,
    canonicalUrl: string,
    options?: LookupOptions,
): Promise<{ entry: IndexEntry; record: ExtendedCache; report: ReportEntry[] }> => {
    for (;;) {
        await settled(state);
        ensureInitialized(state);

        // A url that nothing loaded answers is looked for in the catalog; one that is loaded,
        // even outside the context of the reference, is answered from what is loaded.
        let found = choose(state, canonicalUrl, options);
        if (!found && state.config.resolveMissing && (await installMissingOnce(state, canonicalUrl, options))) {
            found = choose(state, canonicalUrl, options);
        }
        if (!found) {
            if ((state.cache.entries[canonicalUrl] || []).length === 0) {
                throw new FcmError("NOT_FOUND", `Cannot resolve canonical URL: ${canonicalUrl}`);
            }
            throw new FcmError("NO_MATCH", `No matching resource found for ${canonicalUrl} with given options`);
        }
        // The index the choice was made over, and its report: settling may read files
        // (`several: "errorIfDifferent"` compares the candidates), and an index put meanwhile
        // is another one — its files may be gone, and what is said of this choice is not said
        // in its report. Only then the choice is made again, over the index in place.
        const record = state.cache;
        const report = state.reportEntries;
        let settledChoice: Awaited<ReturnType<typeof settleChoice>>;
        try {
            settledChoice = await settleChoice(canonicalUrl, options, found, state.choiceSettings, (entry) =>
                contentIn(state, record, entry, report),
            );
        } catch (error) {
            await settled(state);
            if (record === state.cache) throw error;
            continue;
        }
        for (const entry of settledChoice.said) sayOnce(state, report, entry);
        return { entry: settledChoice.entry, record, report };
    }
};

const resolveEntry = async (state: ManagerState, canonicalUrl: string, options?: LookupOptions): Promise<IndexEntry> =>
    entryCopy((await chosen(state, canonicalUrl, options)).entry);

const resolve = async (
    state: ManagerState,
    canonicalUrl: string,
    options?: {
        package?: string;
        version?: string;
        sourceContext?: SourceContext;
    },
): Promise<Resource> => {
    // The entry and its resource are of one index. An index replaced between the two may
    // have had its files removed (flushCache): only then the question is asked again.
    for (;;) {
        const { entry, record, report } = await chosen(state, canonicalUrl, options);
        try {
            return await contentIn(state, record, entry, report);
        } catch (error) {
            await settled(state);
            if (record === state.cache) throw error;
        }
    }
};

// The resource of an entry as its package holds it, patches applied. Nothing of the index
// is written over it: its id is the id of the resource, and two packages that hold the
// same resource hold the same JSON.
// `said` is the report of that index: what a patch says of the resource is said there, not
// in the report of an index put while the file was read.
const contentIn = async (
    state: ManagerState,
    record: ExtendedCache,
    reference: Reference,
    said: ReportEntry[],
): Promise<Resource> => {
    const metadata = record.referenceManager.get(reference.id);
    if (!metadata) throw new FcmError("INVALID_REFERENCE", `Invalid reference ID: ${reference.id}`);
    let parsed: Resource;
    try {
        parsed = JSON.parse(await afs.readFile(metadata.filePath, "utf-8")) as Resource;
    } catch (err) {
        throw new FcmError("READ_FAILED", `Failed to read resource: ${err}`, { cause: err });
    }
    // The index is how the resource was found: a file that is another kind of resource is
    // not the one that was asked for.
    if (parsed?.resourceType !== metadata.resourceType) {
        throw new FcmError(
            "READ_FAILED",
            `${metadata.filePath} is a ${String(parsed?.resourceType)}, the index of ${metadata.packageName}#${metadata.packageVersion} says ${metadata.resourceType}`,
        );
    }
    const pkg = { name: metadata.packageName, version: metadata.packageVersion };
    let patched: Resource | null;
    try {
        patched = applyPatches(state.effectivePatches.fhirResource, pkg, parsed, (entry) => {
            said.push(entry);
        });
    } catch (err) {
        throw new FcmError("READ_FAILED", `Failed to read resource: ${err}`, { cause: err });
    }
    return patched ?? parsed;
};

const read = async (state: ManagerState, reference: Reference): Promise<Resource> => {
    await settled(state);
    ensureInitialized(state);
    return contentIn(state, state.cache, reference, state.reportEntries);
};

type EntryFilter = { kind?: string; url?: string; type?: string; version?: string; package?: PackageId };

// The entries of the index themselves, for the manager's own use.
const entriesOf = (state: ManagerState, params: EntryFilter, record: ExtendedCache = state.cache): IndexEntry[] => {
    let results: IndexEntry[] = params.url ? (record.entries[params.url] ?? []) : Object.values(record.entries).flat();
    if (params.kind !== undefined) results = results.filter((e) => e.kind === params.kind);
    if (params.type !== undefined) results = results.filter((e) => e.type === params.type);
    if (params.version !== undefined) results = results.filter((e) => e.version === params.version);
    if (params.package) {
        const pkg = params.package;
        results = results.filter((e) => e.package?.name === pkg.name && e.package?.version === pkg.version);
    }
    return results;
};

// An answer made of entries and their files is of one index, whole: the index and its
// report are taken together and read without waiting for a change in between — entries of
// one index are never read from another. An index replaced meanwhile may have had its
// files removed (flushCache): only then the whole answer is made again, from the index in
// place. Without a change of the index nothing is repeated.
const fromOneIndex = async <T>(
    state: ManagerState,
    answer: (record: ExtendedCache, report: ReportEntry[]) => Promise<T>,
): Promise<T> => {
    for (;;) {
        await settled(state);
        ensureInitialized(state);
        const record = state.cache;
        try {
            return await answer(record, state.reportEntries);
        } catch (error) {
            // A change under way may be the reason (a flush removes the files before it
            // drops the index): wait for it, then see whether the index is still this one.
            await settled(state);
            if (record === state.cache) throw error;
        }
    }
};

const searchEntries = async (state: ManagerState, params: EntryFilter): Promise<IndexEntry[]> => {
    await settled(state);
    ensureInitialized(state);
    return entriesOf(state, params).map(entryCopy);
};

const search = async (
    state: ManagerState,
    params: {
        kind?: string;
        url?: string;
        type?: string;
        version?: string;
        package?: PackageId;
    },
): Promise<Resource[]> =>
    fromOneIndex(state, (record, report) =>
        Promise.all(entriesOf(state, params, record).map((entry) => contentIn(state, record, entry, report))),
    );

const smartSearch = async (
    state: ManagerState,
    searchTerms: string[],
    filters?: {
        resourceType?: string;
        type?: string;
        kind?: string;
        package?: PackageId;
    },
): Promise<IndexEntry[]> => {
    await settled(state);
    ensureInitialized(state);

    // Start with base search using filters
    let results = await searchEntries(state, {
        kind: filters?.kind,
        package: filters?.package,
    });

    // Apply resourceType filter
    if (filters?.resourceType) {
        results = results.filter((entry) => entry.resourceType === filters.resourceType);
    }

    // Apply type filter
    if (filters?.type) {
        results = results.filter((entry) => entry.type === filters.type);
    }

    // Apply smart search filtering
    return filterBySmartSearch(results, searchTerms);
};

const searchParametersIn = (state: ManagerState, resourceType: string): Promise<SearchParameter[]> =>
    fromOneIndex(state, async (record, report) => {
        const found: SearchParameter[] = [];
        // By resourceType, not type: the `type` of a SearchParameter is the kind of the
        // parameter (token, string, …).
        for (const entry of entriesOf(state, {}, record)) {
            if (entry.resourceType !== "SearchParameter") continue;
            const resource = await contentIn(state, record, entry, report);
            const bases = resource.base || [];
            if (Array.isArray(bases) && bases.includes(resourceType)) {
                found.push(resource as unknown as SearchParameter);
            }
        }
        return found.sort((a, b) => (a.code || "").localeCompare(b.code || ""));
    });

const getSearchParametersForResource = async (
    state: ManagerState,
    resourceType: string,
): Promise<SearchParameter[]> => {
    await settled(state);
    ensureInitialized(state);

    // Asked twice at once it is read once. The index dropped or built again while the list
    // is read forgets the key (forgetComputed): the list is the answer of the index it was
    // asked of, given to who asked, and not kept for the next one.
    const results = await state.searchParameters.getOrSet(state.kept.key(resourceType), () =>
        searchParametersIn(state, resourceType),
    );
    // What is kept is never handed out: a caller that changes its list changes no one else's.
    return structuredClone(results);
};

// resolveMissing: the catalog names packages that hold the url. A candidate is checked
// (name, version, FHIR version of its package.json) before it is installed, installed, and
// kept only when the question — with all its filters — is then answered; otherwise the
// install is undone. Each download costs one of maxInstalls, reserved before it starts.
const missingKeyOf = (canonicalUrl: string, options?: LookupOptions): string =>
    JSON.stringify([
        canonicalUrl,
        options?.version ?? "",
        options?.package ?? "",
        options?.sourceContext?.package
            ? `${options.sourceContext.package.name}#${options.sourceContext.package.version}`
            : "",
    ]);

const installMissingOnce = (state: ManagerState, canonicalUrl: string, options?: LookupOptions): Promise<boolean> => {
    const rm = state.config.resolveMissing;
    if (!rm || !/^https?:\/\//.test(canonicalUrl)) return Promise.resolve(false);
    const key = missingKeyOf(canonicalUrl, options);
    if (state.missingKeys.has(key)) return Promise.resolve(false);
    // Installs run one at a time; the same question asked twice at once finds, after
    // waiting, what the first one installed, and asks nothing.
    return exclusive(state, async () => {
        if (await lookupEntry(state, canonicalUrl, options)) return true;
        if (state.missingKeys.has(key)) return false;
        return installMissing(state, canonicalUrl, options, key);
    });
};

const installMissing = async (
    state: ManagerState,
    canonicalUrl: string,
    options: LookupOptions | undefined,
    key: string,
): Promise<boolean> => {
    const rm = state.config.resolveMissing;
    if (!rm || state.installsLeft <= 0) return false;
    const doFetch = rm.fetch ?? globalThis.fetch;
    const catalog = rm.catalog.replace(/\/+$/, "");
    let body: unknown;
    try {
        const res = await doFetch(`${catalog}/catalog?canonical=${encodeURIComponent(canonicalUrl)}`, {
            headers: { Accept: "application/json" },
        });
        // A catalog that does not answer is not an answer: nothing is remembered.
        if (!res.ok) {
            failedFetch(state, canonicalUrl, undefined, `catalog: HTTP ${res.status}`);
            return false;
        }
        body = await res.json();
    } catch (error) {
        failedFetch(state, canonicalUrl, undefined, `catalog: ${messageOf(error)}`);
        return false;
    }
    if (!Array.isArray(body)) {
        failedFetch(state, canonicalUrl, undefined, "catalog: the answer is not a list");
        return false;
    }
    const fhir = majorMinor(rm.fhirVersion);
    const candidates = (body as CatalogEntry[]).filter(
        (e) =>
            typeof e?.name === "string" &&
            typeof e?.version === "string" &&
            typeof e?.fhirVersion === "string" &&
            // The specification is never fetched for one url: a run states its core.
            (rm.allowCore === true || !isSpecificationPackage(e.name)) &&
            majorMinor(e.fhirVersion) === fhir &&
            (!options?.package || e.name === options.package),
    );
    const context = options?.sourceContext?.package;
    // The packages the package of the reference depends on come first, nearest first, in
    // the version it names (pick.ts); then the version asked for, then the newest.
    const closure = context ? dependencyClosure(context, packagesHeld(state)).edges : [];
    const ranked = rankCandidates(candidates, closure, options?.version);

    const dir = Path.join(state.workingDir, FETCHED_DIR);
    // An absence is remembered only when every candidate was looked at and none failed:
    // a download that failed, or a budget that ran out, says nothing about the url.
    let failed = false;
    for (const candidate of ranked) {
        if (state.installsLeft <= 0) {
            failedFetch(state, canonicalUrl, undefined, "maxInstalls reached");
            return false;
        }
        // The index holds one version of a package: a version of a package that is already
        // there is never installed over it (that would take away what an earlier answer
        // gave). Asking for another version of such a package is a miss.
        if (state.cache.packages[candidate.name]) continue;
        state.installsLeft -= 1;
        const tgzUrl = candidate.url ?? `${catalog}/${candidate.name}/${candidate.version}`;
        let bytes: Uint8Array;
        const candidateId = { name: candidate.name, version: candidate.version };
        try {
            const res = await doFetch(tgzUrl);
            if (!res.ok) {
                failed = true;
                failedFetch(state, canonicalUrl, candidateId, `${tgzUrl}: HTTP ${res.status}`);
                continue;
            }
            bytes = new Uint8Array(await res.arrayBuffer());
        } catch (error) {
            failed = true;
            failedFetch(state, canonicalUrl, candidateId, `${tgzUrl}: ${messageOf(error)}`);
            continue;
        }
        const pkg = packageJsonOfTgz(bytes);
        if (!pkg) {
            // Not a package that can be read (a broken gzip, no package.json): the download
            // failed, it says nothing about whether the definition exists.
            failed = true;
            failedFetch(state, canonicalUrl, candidateId, `${tgzUrl}: not a readable package archive`);
            continue;
        }
        const fhirVersions = Array.isArray(pkg?.fhirVersions) ? (pkg.fhirVersions as unknown[]) : [];
        if (
            pkg?.name !== candidate.name ||
            pkg?.version !== candidate.version ||
            !fhirVersions.some((v) => typeof v === "string" && majorMinor(v) === fhir)
        ) {
            continue;
        }
        await ensureDir(dir);
        // The file is named by its content: what is installed is exactly the bytes checked
        // above. A file of an earlier run under the same name holds the same bytes; one with
        // other bytes has another name and is never read or overwritten.
        // Only what this attempt adds is taken back: a file, a spec or a meta that was
        // there before stays.
        const { archivePath, fileBefore } = await placeArchive(dir, candidate, bytes);
        const before = standing(state);
        const undo = async (): Promise<void> => {
            putBack(state, before);
            if (!fileBefore) await afs.rm(archivePath, { force: true });
        };
        let id: PackageId;
        try {
            id = await addTgzPackageNow(state, { archivePath });
        } catch (error) {
            failed = true;
            failedFetch(state, canonicalUrl, candidateId, `install: ${messageOf(error)}`);
            await undo();
            continue;
        }
        if (await lookupEntry(state, canonicalUrl, options)) {
            state.fetchedEntries.push({ kind: "fetched", url: canonicalUrl, package: id, from: "catalog" });
            return true;
        }
        await undo();
    }
    if (!failed) state.missingKeys.add(key);
    return false;
};

const packageJson = async (state: ManagerState, packageName: PackageName): Promise<PackageJson> => {
    await settled(state);
    ensureInitialized(state);
    const pkg = state.cache.packages[packageName];
    if (!pkg) throw new FcmError("PACKAGE_NOT_FOUND", `Package ${packageName} not found`);
    return structuredClone(pkg.packageJson);
};

const addTgzPackage = (state: ManagerState, config: TgzPackageConfig): Promise<PackageId> =>
    exclusive(state, () => restoring(state, () => addTgzPackageNow(state, config)));

// Without the queue: resolveMissing calls it from inside its own turn and undoes it itself.
const addTgzPackageNow = async (state: ManagerState, config: TgzPackageConfig): Promise<PackageId> => {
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

const addLocalPackage = (state: ManagerState, config: LocalPackageConfig): Promise<PackageId> =>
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
const flushCache = (state: ManagerState): Promise<void> =>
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
const prune = (state: ManagerState): Promise<string[]> =>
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

export const createCanonicalManager = (config: Config): CanonicalManager => {
    const state = createManagerState(config);

    const manager: CanonicalManager = {
        init: () => init(state),
        destroy: () => destroy(state),
        packages: () => getPackages(state),
        addPackages: (...newPackages) => addPackages(state, ...newPackages),
        addTgzPackage: (config) => addTgzPackage(state, config),
        addLocalPackage: (config) => addLocalPackage(state, config),
        flushCache: () => flushCache(state),
        prune: () => prune(state),
        revision: () => state.revision,
        resolveEntry: (canonicalUrl, options) => resolveEntry(state, canonicalUrl, options),
        resolve: (canonicalUrl, options) => resolve(state, canonicalUrl, options),
        read: (reference) => read(state, reference),
        searchEntries: (params) => searchEntries(state, params),
        search: (params) => search(state, params),
        smartSearch: (searchTerms, filters) => smartSearch(state, searchTerms, filters),
        getSearchParametersForResource: (resourceType) => getSearchParametersForResource(state, resourceType),
        packageJson: (packageName) => packageJson(state, packageName),
        report: (): ReportEntry[] => [...state.reportEntries, ...state.fetchedEntries],
    };
    // The chain asked in order: resources in memory, your own resolvers, the installed
    // packages (src/chain.ts). Without either, the manager itself.
    // The resources are a manager with the settings of this one: a choice among them is judged
    // as a choice among the packages is.
    const inMemory = state.config.resources
        ? [
              createMemoryManager({
                  packages: [{ ...MEMORY_PACKAGE, resources: memoryResourceList(state.config.resources) }],
                  ...(state.config.choice ? { choice: state.config.choice } : {}),
              }),
          ]
        : [];
    const chain = [...inMemory, ...(state.config.resolvers ?? [])];
    return chain.length > 0 ? chainManagers(...chain, manager) : manager;
};
