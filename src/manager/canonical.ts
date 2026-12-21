/**
 * Main CanonicalManager implementation
 */

import { createHash } from "node:crypto";
import * as afs from "node:fs/promises";
import * as Path from "node:path";
import { gunzipSync } from "node:zlib";
import {
    cacheRecordPaths,
    calculatePackageLockHash,
    createCacheRecord,
    flushCache as flushCacheFromDisk,
    loadCacheRecordFromDisk,
    saveCacheRecordToDisk,
} from "../cache.js";
import { chainManagers } from "../chain.js";
import { DEFAULT_REGISTRY } from "../constants.js";
import { FcmError, isMissingFile } from "../errors.js";
import { ensureDir, fileExists } from "../fs/index.js";
import { installLocalFolder, installTgzPackage } from "../local.js";
import { createMemoryManager } from "../memory.js";
import { detectPackageManager, installPackages, readPatchedPackageJson } from "../package.js";
import { applyPatches } from "../patches.js";
import { type DependenciesOf, pickEntry, pinnedVersions, rankCandidates } from "../pick.js";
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
import { isPathSpec, normalizePackageSpec, parsePackageRef } from "./package-spec.js";

/**
 * Resolve the effective `packageIndex` mode, translating the deprecated
 * `ignorePackageIndex` boolean. Throws if both are set.
 */
const resolvePackageIndexMode = (config: Config): PackageIndexMode => {
    // No deprecated flag → just use packageIndex (default "use").
    if (config.ignorePackageIndex === undefined) return config.packageIndex ?? "use";

    if (config.packageIndex !== undefined) {
        throw new FcmError(
            "INVALID_CONFIG",
            "Cannot set both `packageIndex` and the deprecated `ignorePackageIndex`. Use `packageIndex` only.",
        );
    }
    console.warn(
        '`ignorePackageIndex` is deprecated; use `packageIndex` instead ("regenerate" replaces `true`, "use" replaces `false`).',
    );
    return config.ignorePackageIndex ? "regenerate" : "use";
};

/** A diagnostics sink plus the backing entries array exposed via `report()`. */
type CatalogEntry = { name: string; version: string; fhirVersion?: string; url?: string };

// The core packages are never fetched this way: a run states its core.
const CORE_PACKAGE = /^hl7\.fhir\.r\d+b?\.(core|expansions|elements)$/;

const majorMinor = (v: string): string => v.split(".").slice(0, 2).join(".");

// semver order: numbers compare as numbers, a pre-release is lower than its release.
const compareIds = (x: string, y: string): number => {
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) - Number(y);
    if (nx) return -1;
    if (ny) return 1;
    if (x === y) return 0;
    return x < y ? -1 : 1;
};

const compareVersions = (a: string, b: string): number => {
    const split = (v: string): [string[], string[]] => {
        const core = v.split("+")[0] ?? "";
        const dash = core.indexOf("-");
        const main = dash < 0 ? core : core.slice(0, dash);
        const pre = dash < 0 ? "" : core.slice(dash + 1);
        return [main.split("."), pre === "" ? [] : pre.split(".")];
    };
    const [ma, pa] = split(a);
    const [mb, pb] = split(b);
    for (let i = 0; i < Math.max(ma.length, mb.length); i++) {
        const c = compareIds(ma[i] ?? "0", mb[i] ?? "0");
        if (c !== 0) return c;
    }
    if (pa.length === 0 || pb.length === 0) return pb.length - pa.length;
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = pa[i];
        const y = pb[i];
        if (x === undefined) return -1;
        if (y === undefined) return 1;
        const c = compareIds(x, y);
        if (c !== 0) return c;
    }
    return 0;
};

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

const createReportSink = (): { sink: PatchReportSink; entries: ReportEntry[] } => {
    const entries: ReportEntry[] = [];
    return {
        entries,
        sink: (entry) => {
            entries.push(entry);
        },
    };
};

/** Compose `config.patches` (and the deprecated `preprocessPackage`, last) into one effective patch. */
const resolveEffectivePatch = (config: Config): Patches => {
    const configured = config.patches ?? {};
    const patches: Patches = {
        packageJson: [...(configured.packageJson ?? [])],
        indexEntry: [...(configured.indexEntry ?? [])],
        fhirResource: [...(configured.fhirResource ?? [])],
    };
    if (config.preprocessPackage) {
        const legacy = config.preprocessPackage;
        // The legacy hook predates per-phase handlers: it takes a kind-tagged PreprocessContext
        // and only transforms packages/resources. Bridge it — add `kind` going in, strip it (and
        // guard against a wrong-kind return) coming out — as packageJson/fhirResource handlers.
        patches.packageJson.push((pkg, packageJson) => {
            const r = legacy({ kind: "package", package: pkg, packageJson });
            return r.kind === "package" ? r.packageJson : undefined;
        });
        patches.fhirResource.push((pkg, resource) => {
            const r = legacy({ kind: "resource", package: pkg, resource });
            return r.kind === "resource" ? r.resource : undefined;
        });
    }
    return patches;
};

interface LocalPackageEntry {
    config: LocalPackageConfig & { path: string };
    cacheKeyPart: string;
}

const hashLocalPackageSource = async (dirPath: string): Promise<string> => {
    const hash = createHash("sha256");

    const walk = async (currentPath: string) => {
        const entries = await afs.readdir(currentPath, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            if (entry.name === "node_modules" || entry.name === ".git") {
                continue;
            }
            const fullPath = Path.join(currentPath, entry.name);
            if (entry.isDirectory()) {
                hash.update(`dir:${fullPath}`);
                await walk(fullPath);
            } else if (entry.isFile()) {
                hash.update(`file:${fullPath}`);
                const content = await afs.readFile(fullPath);
                hash.update(content);
            }
        }
    };

    await walk(dirPath);
    return hash.digest("hex");
};

const createLocalCacheKeyPart = async (config: LocalPackageConfig & { path: string }): Promise<string> => {
    const dependencies = config.dependencies ? [...config.dependencies].sort() : [];
    const sourceHash = await hashLocalPackageSource(config.path);
    return JSON.stringify({
        type: "local",
        name: config.name,
        version: config.version,
        path: config.path,
        dependencies,
        sourceHash,
    });
};

export const createCanonicalManager = (config: Config): CanonicalManager => {
    const workingDir = config.workingDir;
    const packageSpecs = [...(config.packages ?? [])].map(normalizePackageSpec);
    const localPackages = new Map<string, LocalPackageEntry>();
    const pathPackageMeta = new Map<string, PackageId>();
    const packageManager = config.packageManager ?? detectPackageManager();
    if (!packageManager) {
        throw new FcmError(
            "NO_PACKAGE_MANAGER",
            "No package manager found. Please install bun or npm, or set Config.packageManager.",
        );
    }
    const getCacheKeyPackages = () => {
        const localParts = Array.from(localPackages.values()).map((entry) => entry.cacheKeyPart);
        return [...packageSpecs, ...localParts];
    };
    const refreshLocalPackageCacheKeys = async (): Promise<void> => {
        if (localPackages.size === 0) return;
        await Promise.all(
            Array.from(localPackages.values()).map(async (entry) => {
                entry.cacheKeyPart = await createLocalCacheKeyPart(entry.config);
            }),
        );
    };
    const localPackageTargetPath = (packageName: PackageName, npmPackagePath: string): string => {
        const segments = packageName.startsWith("@") ? packageName.split("/") : [packageName];
        return Path.join(npmPackagePath, "node_modules", ...segments);
    };
    const ensureLocalPackagesPresent = async (npmPackagePath: string): Promise<boolean> => {
        if (localPackages.size === 0) return true;
        for (const entry of localPackages.values()) {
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

    // Ensure registry URL ends with /
    let registry = DEFAULT_REGISTRY;
    if (config.registry) {
        registry = config.registry.endsWith("/") ? config.registry : `${config.registry}/`;
    }

    // The index. Never changed where it stands: a build fills a record of its own and puts it
    // in place whole, a drop puts an empty one — a build that fails leaves nothing behind.
    let cache = createCacheRecord();
    let initialized = false;
    // Grows each time the index is built or dropped — every change of what is answered goes
    // through one of the two (CanonicalManager.revision).
    let revision = 0;
    const searchParamsCache = new Map<string, SearchParameter[]>();

    // Composed patch + de-duped diagnostics sink, built once and used at all three phases.
    const { sink: reportSink, entries: reportEntries } = createReportSink();
    // What resolveMissing installed: kept across rebuilds (destroy() clears reportEntries).
    const fetchedEntries: ReportEntry[] = [];
    const failedFetch = (url: string, pkg: { name: string; version: string } | undefined, reason: string): void => {
        fetchedEntries.push({ kind: "fetch-failed", url, ...(pkg ? { package: pkg } : {}), reason });
    };
    // A question resolveMissing could not answer (url + version + package + context): not asked again.
    const missingKeys = new Set<string>();
    let installsLeft = config.resolveMissing?.maxInstalls ?? 10;
    // The index changes one change at a time — a package added, an install of resolveMissing;
    // readers wait while one runs.
    let mutation: Promise<void> = Promise.resolve();
    let mutating = 0;
    const settled = async (): Promise<void> => {
        while (mutating > 0) await mutation;
    };
    const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
        mutating += 1;
        const run = mutation.then(work);
        mutation = run
            .then(
                () => undefined,
                () => undefined,
            )
            .finally(() => {
                mutating -= 1;
            });
        return run;
    };
    const effectivePatches = resolveEffectivePatch(config);

    const installConfiguredLocalPackages = async (npmPackagePath: string): Promise<void> => {
        const skipDependencyInstall = config.skipLocalDependencyInstall === true;
        for (const entry of localPackages.values()) {
            await installLocalFolder(entry.config, npmPackagePath);
            if (!skipDependencyInstall && entry.config.dependencies && entry.config.dependencies.length > 0) {
                await installPackages(entry.config.dependencies, npmPackagePath, packageManager, registry, {
                    patches: effectivePatches.packageJson,
                    report: reportSink,
                });
            }
        }
    };

    const ensureInitialized = (): void => {
        if (!initialized) {
            throw new FcmError("NOT_INITIALIZED", "CanonicalManager not initialized. Call init() first.");
        }
    };

    const rebuildWithCurrentConfig = async (): Promise<void> => {
        if (initialized) {
            await destroy();
        }
        await init();
    };

    const packageRefToPackageMeta = async () => {
        ensureInitialized();
        const { npmRootPackageJsonFile } = cacheRecordPaths(workingDir, packageManager, getCacheKeyPackages());
        const rootPackageDeps =
            (
                JSON.parse(await afs.readFile(npmRootPackageJsonFile, "utf8")) as {
                    dependencies?: Record<string, string>;
                }
            ).dependencies ?? {};

        const res: Record<string, PackageId> = {};

        const resolveHttpSpec = (pkgRef: string): PackageId | undefined => {
            for (const [depName, depVersion] of Object.entries(rootPackageDeps)) {
                if (depVersion === pkgRef) {
                    const packageInfo = cache.packages[depName];
                    if (!packageInfo) throw new FcmError("PACKAGE_NOT_FOUND", `Package not found: ${depName}`);
                    return { name: packageInfo.id.name, version: packageInfo.id.version };
                }
            }
            return undefined;
        };

        const getMetaForRef = (pkgRef: string): PackageId | undefined => {
            if (pathPackageMeta.has(pkgRef)) {
                return pathPackageMeta.get(pkgRef);
            }

            if (pkgRef.startsWith("http://") || pkgRef.startsWith("https://")) {
                return resolveHttpSpec(pkgRef);
            }

            if (isPathSpec(pkgRef)) {
                const meta = pathPackageMeta.get(pkgRef);
                if (meta) return meta;
            }

            const parsed = parsePackageRef(pkgRef);
            const packageInfo = cache.packages[parsed.name];
            if (packageInfo) {
                return { name: packageInfo.id.name, version: packageInfo.id.version };
            }
            return parsed;
        };

        for (const pkgRef of packageSpecs) {
            const meta = getMetaForRef(pkgRef);
            if (meta) {
                res[pkgRef] = meta;
            }
        }

        for (const entry of localPackages.values()) {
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

        return res;
    };

    const init = async (): Promise<Record<string, PackageId>> => {
        if (initialized) return packageRefToPackageMeta();
        // The report explains one build: what a build that failed said is not said twice.
        reportEntries.length = 0;

        // Validate + resolve up front so the both-set error / deprecation fires regardless of cache state.
        const packageIndexMode = resolvePackageIndexMode(config);
        if (config.ignorePackageIndex !== undefined) {
            reportSink({
                kind: "deprecation",
                message: "`ignorePackageIndex` is deprecated; use `packageIndex`.",
            });
        }

        await refreshLocalPackageCacheKeys();
        await ensureDir(workingDir);
        if (config.dropCache) {
            await flushCacheFromDisk(workingDir);
        }
        const { cacheKey, npmPackagePath } = cacheRecordPaths(workingDir, packageManager, getCacheKeyPackages());

        const cachedData = await loadCacheRecordFromDisk(workingDir, cacheKey);
        const nodeModulesPath = Path.join(npmPackagePath, "node_modules");
        const hasInstalledPackages = await fileExists(nodeModulesPath);

        let isCacheValid = false;

        if (cachedData !== undefined && hasInstalledPackages) {
            const cacheKeyMatches = cachedData.cacheKey === cacheKey;

            const currentLockHash = await calculatePackageLockHash(npmPackagePath);
            const lockHashMatches =
                currentLockHash === undefined ||
                cachedData.packageLockHash === undefined ||
                currentLockHash === cachedData.packageLockHash;

            const cachedPackagesPresent = await areCachedPackagePathsPresent(cachedData.packages);

            const localPackagesPresent = await ensureLocalPackagesPresent(npmPackagePath);

            const cachedManifestsCurrent =
                cachedPackagesPresent &&
                (await areCachedManifestsCurrent(cachedData.packages, effectivePatches.packageJson));

            isCacheValid =
                cacheKeyMatches &&
                lockHashMatches &&
                cachedPackagesPresent &&
                localPackagesPresent &&
                cachedManifestsCurrent;
        }

        const next = createCacheRecord();
        if (isCacheValid && cachedData) {
            next.entries = cachedData.entries;
            next.packages = cachedData.packages;
            Object.entries(cachedData.references).forEach(([id, metadata]) => {
                next.referenceManager.set(id, metadata);
            });
        } else {
            await installPackages(packageSpecs, npmPackagePath, packageManager, registry, {
                patches: effectivePatches.packageJson,
                report: reportSink,
            });
            await installConfiguredLocalPackages(npmPackagePath);
            // A manager with no packages yet (resolveMissing fills it) has nothing installed.
            await ensureDir(nodeModulesPath);
            await loadPackagesIntoCache(next, npmPackagePath, {
                packageIndexMode,
                patches: effectivePatches,
                report: reportSink,
            });
            await saveCacheRecordToDisk(next, workingDir, packageManager, getCacheKeyPackages());
        }

        applyIndexEntryPatches(next, effectivePatches.indexEntry, reportSink);

        // In one step, with nothing awaited in between: the index, that it is there, its number.
        cache = next;
        initialized = true;
        revision += 1;
        return packageRefToPackageMeta();
    };

    const destroy = async (): Promise<void> => {
        cache = createCacheRecord();
        searchParamsCache.clear();
        // The report explains the index being torn down.
        reportEntries.length = 0;
        initialized = false;
        revision += 1;
    };

    const getPackages = async (): Promise<PackageId[]> => {
        await settled();
        ensureInitialized();
        return Object.values(cache.packages).map((p: PackageInfo) => ({ ...p.id }));
    };

    // A change of the packages that fails takes back what it asked for: the list of packages
    // is the one before it, and a manager that was ready is built again over that list. The
    // error thrown is the error of the change. When the old list does not build either, the
    // manager is left not initialized — the next init() says why.
    const restoring = async <T>(change: () => Promise<T>): Promise<T> => {
        const specs = [...packageSpecs];
        const metas = new Map(pathPackageMeta);
        const locals = new Map(localPackages);
        const wasReady = initialized;
        try {
            return await change();
        } catch (error) {
            packageSpecs.splice(0, packageSpecs.length, ...specs);
            pathPackageMeta.clear();
            for (const [key, meta] of metas) pathPackageMeta.set(key, meta);
            localPackages.clear();
            for (const [key, entry] of locals) localPackages.set(key, entry);
            if (wasReady) await rebuildWithCurrentConfig().catch(() => undefined);
            throw error;
        }
    };

    // A package added is a change of the index like an install of resolveMissing: one at a
    // time, and who asks meanwhile waits for it (settled) instead of finding no index.
    const addPackages = (...newPackages: string[]): Promise<Record<string, PackageId>> =>
        exclusive(() => restoring(() => addPackagesNow(...newPackages)));

    const addPackagesNow = async (...newPackages: string[]): Promise<Record<string, PackageId>> => {
        if (newPackages.length === 0) return packageRefToPackageMeta();

        const normalized = newPackages.map(normalizePackageSpec);
        const packagesToAdd = normalized.filter((pkg) => !packageSpecs.includes(pkg));
        if (packagesToAdd.length !== 0) {
            packageSpecs.push(...packagesToAdd);
        }

        if (!initialized) {
            await init();
            return packageRefToPackageMeta();
        }

        if (packagesToAdd.length > 0) {
            await destroy();
            await init();
        }
        return packageRefToPackageMeta();
    };

    type LookupOptions = { package?: string; version?: string; sourceContext?: SourceContext };

    // The index alone, with the filters of the question; nothing is installed here.
    // `package` and `version` are filters; `sourceContext` only orders what passes them:
    // an entry of the context package itself comes first. The version of a package is not
    // the version of a resource in it.
    // One rule for every manager (pick.ts): a version asked for, else the package of the
    // reference, its dependencies (from the package.json of each installed package), then the
    // first entry.
    // The index holds one version of a package. The package a reference is written in must
    // be that very version (another version's manifest would choose for it); a dependency edge
    // may be answered by the version the index holds.
    const dependenciesOf: DependenciesOf = (pkg, exact) => {
        const info = cache.packages[pkg.name];
        if (!info || (exact && info.id.version !== pkg.version)) return undefined;
        return info.packageJson?.dependencies as Record<string, string> | undefined;
    };
    const choose = (canonicalUrl: string, options?: LookupOptions): IndexEntry | undefined =>
        pickEntry(cache.entries[canonicalUrl] || [], options, dependenciesOf);

    const lookupEntry = async (canonicalUrl: string, options?: LookupOptions): Promise<IndexEntry | undefined> =>
        choose(canonicalUrl, options);

    // What is answered is a copy: the index is changed by a build only, never by who asked.
    const entryCopy = (entry: IndexEntry): IndexEntry => ({
        ...entry,
        ...(entry.package ? { package: { ...entry.package } } : {}),
    });

    const resolveEntry = async (canonicalUrl: string, options?: LookupOptions): Promise<IndexEntry> => {
        await settled();
        ensureInitialized();

        let found = await lookupEntry(canonicalUrl, options);
        if (!found && config.resolveMissing && (await installMissingOnce(canonicalUrl, options))) {
            found = await lookupEntry(canonicalUrl, options);
        }
        if (found) return entryCopy(found);
        if ((cache.entries[canonicalUrl] || []).length === 0) {
            throw new FcmError("NOT_FOUND", `Cannot resolve canonical URL: ${canonicalUrl}`);
        }
        throw new FcmError("NO_MATCH", `No matching resource found for ${canonicalUrl} with given options`);
    };

    const resolve = async (
        canonicalUrl: string,
        options?: {
            package?: string;
            version?: string;
            sourceContext?: SourceContext;
        },
    ): Promise<Resource> => {
        const entry = await resolveEntry(canonicalUrl, options);
        return read(entry);
    };

    const read = async (reference: Reference): Promise<Resource> => {
        await settled();
        ensureInitialized();

        const metadata = cache.referenceManager.get(reference.id);
        if (!metadata) {
            throw new FcmError("INVALID_REFERENCE", `Invalid reference ID: ${reference.id}`);
        }

        try {
            const content = await afs.readFile(metadata.filePath, "utf-8");
            const parsed = JSON.parse(content);

            let resource: Resource = {
                ...parsed,
                id: reference.id,
                resourceType: reference.resourceType,
            };

            const result = applyPatches(
                effectivePatches.fhirResource,
                { name: metadata.packageName, version: metadata.packageVersion },
                resource,
                reportSink,
            );
            if (result) resource = result;

            return resource;
        } catch (err) {
            throw new FcmError("READ_FAILED", `Failed to read resource: ${err}`, { cause: err });
        }
    };

    type EntryFilter = { kind?: string; url?: string; type?: string; version?: string; package?: PackageId };

    // The entries of the index themselves, for the manager's own use.
    const entriesOf = (params: EntryFilter): IndexEntry[] => {
        let results: IndexEntry[] = params.url
            ? (cache.entries[params.url] ?? [])
            : Object.values(cache.entries).flat();
        if (params.kind !== undefined) results = results.filter((e) => e.kind === params.kind);
        if (params.type !== undefined) results = results.filter((e) => e.type === params.type);
        if (params.version !== undefined) results = results.filter((e) => e.version === params.version);
        if (params.package) {
            const pkg = params.package;
            results = results.filter((e) => e.package?.name === pkg.name && e.package?.version === pkg.version);
        }
        return results;
    };

    const searchEntries = async (params: EntryFilter): Promise<IndexEntry[]> => {
        await settled();
        ensureInitialized();
        return entriesOf(params).map(entryCopy);
    };

    const search = async (params: {
        kind?: string;
        url?: string;
        type?: string;
        version?: string;
        package?: PackageId;
    }): Promise<Resource[]> => {
        const entries = await searchEntries(params);
        const resources = await Promise.all(entries.map((entry) => read(entry)));
        return resources;
    };

    const smartSearch = async (
        searchTerms: string[],
        filters?: {
            resourceType?: string;
            type?: string;
            kind?: string;
            package?: PackageId;
        },
    ): Promise<IndexEntry[]> => {
        await settled();
        ensureInitialized();

        // Start with base search using filters
        let results = await searchEntries({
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

    const getSearchParametersForResource = async (resourceType: string): Promise<SearchParameter[]> => {
        await settled();
        ensureInitialized();

        // What is kept is never handed out: a caller that changes its list changes no one else's.
        const kept = searchParamsCache.get(resourceType);
        if (kept) return structuredClone(kept);

        const asked = revision;
        // By resourceType, not type: the `type` of a SearchParameter is the kind of the
        // parameter (token, string, …).
        const results: SearchParameter[] = [];
        for (const entry of entriesOf({}).filter((e) => e.resourceType === "SearchParameter")) {
            const resource = await read(entry);
            const bases = resource.base || [];
            if (Array.isArray(bases) && bases.includes(resourceType)) {
                results.push(resource as unknown as SearchParameter);
            }
        }
        results.sort((a, b) => (a.code || "").localeCompare(b.code || ""));

        // The index was dropped or built again while the list was read: it is the answer of
        // the index it was asked of, and is not kept for the next one.
        if (revision === asked) searchParamsCache.set(resourceType, results);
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

    const installMissingOnce = (canonicalUrl: string, options?: LookupOptions): Promise<boolean> => {
        const rm = config.resolveMissing;
        if (!rm || !/^https?:\/\//.test(canonicalUrl)) return Promise.resolve(false);
        const key = missingKeyOf(canonicalUrl, options);
        if (missingKeys.has(key)) return Promise.resolve(false);
        // Installs run one at a time; the same question asked twice at once finds, after
        // waiting, what the first one installed, and asks nothing.
        return exclusive(async () => {
            if (await lookupEntry(canonicalUrl, options)) return true;
            if (missingKeys.has(key)) return false;
            return installMissing(canonicalUrl, options, key);
        });
    };

    const installMissing = async (
        canonicalUrl: string,
        options: LookupOptions | undefined,
        key: string,
    ): Promise<boolean> => {
        const rm = config.resolveMissing;
        if (!rm || installsLeft <= 0) return false;
        const doFetch = rm.fetch ?? globalThis.fetch;
        const catalog = rm.catalog.replace(/\/+$/, "");
        let body: unknown;
        try {
            const res = await doFetch(`${catalog}/catalog?canonical=${encodeURIComponent(canonicalUrl)}`, {
                headers: { Accept: "application/json" },
            });
            // A catalog that does not answer is not an answer: nothing is remembered.
            if (!res.ok) {
                failedFetch(canonicalUrl, undefined, `catalog: HTTP ${res.status}`);
                return false;
            }
            body = await res.json();
        } catch (error) {
            failedFetch(canonicalUrl, undefined, `catalog: ${messageOf(error)}`);
            return false;
        }
        if (!Array.isArray(body)) {
            failedFetch(canonicalUrl, undefined, "catalog: the answer is not a list");
            return false;
        }
        const fhir = majorMinor(rm.fhirVersion);
        const candidates = (body as CatalogEntry[]).filter(
            (e) =>
                typeof e?.name === "string" &&
                typeof e?.version === "string" &&
                typeof e?.fhirVersion === "string" &&
                (rm.allowCore === true || !CORE_PACKAGE.test(e.name)) &&
                majorMinor(e.fhirVersion) === fhir &&
                (!options?.package || e.name === options.package),
        );
        const context = options?.sourceContext?.package;
        // The version the package of the reference pins — directly or through its
        // dependencies, nearest first — by the same rule as a lookup (pick.ts).
        const pinned = context ? pinnedVersions(context, dependenciesOf) : new Map<string, string>();
        const ranked = rankCandidates(candidates, pinned, options?.version, compareVersions);

        const dir = Path.join(workingDir, "resolve-missing");
        // An absence is remembered only when every candidate was looked at and none failed:
        // a download that failed, or a budget that ran out, says nothing about the url.
        let failed = false;
        for (const candidate of ranked) {
            if (installsLeft <= 0) {
                failedFetch(canonicalUrl, undefined, "maxInstalls reached");
                return false;
            }
            // The index holds one version of a package: a version of a package that is already
            // there is never installed over it (that would take away what an earlier answer
            // gave). Asking for another version of such a package is a miss.
            if (cache.packages[candidate.name]) continue;
            installsLeft -= 1;
            const tgzUrl = candidate.url ?? `${catalog}/${candidate.name}/${candidate.version}`;
            let bytes: Uint8Array;
            const candidateId = { name: candidate.name, version: candidate.version };
            try {
                const res = await doFetch(tgzUrl);
                if (!res.ok) {
                    failed = true;
                    failedFetch(canonicalUrl, candidateId, `${tgzUrl}: HTTP ${res.status}`);
                    continue;
                }
                bytes = new Uint8Array(await res.arrayBuffer());
            } catch (error) {
                failed = true;
                failedFetch(canonicalUrl, candidateId, `${tgzUrl}: ${messageOf(error)}`);
                continue;
            }
            const pkg = packageJsonOfTgz(bytes);
            if (!pkg) {
                // Not a package that can be read (a broken gzip, no package.json): the download
                // failed, it says nothing about whether the definition exists.
                failed = true;
                failedFetch(canonicalUrl, candidateId, `${tgzUrl}: not a readable package archive`);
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
            const specsBefore = [...packageSpecs];
            const metaBefore = pathPackageMeta.get(archivePath);
            const undo = async (): Promise<void> => {
                packageSpecs.splice(0, packageSpecs.length, ...specsBefore);
                if (metaBefore) pathPackageMeta.set(archivePath, metaBefore);
                else pathPackageMeta.delete(archivePath);
                if (!fileBefore) await afs.rm(archivePath, { force: true });
                await rebuildWithCurrentConfig();
            };
            let id: PackageId;
            try {
                id = await addTgzPackageNow({ archivePath });
            } catch (error) {
                failed = true;
                failedFetch(canonicalUrl, candidateId, `install: ${messageOf(error)}`);
                await undo();
                continue;
            }
            if (await lookupEntry(canonicalUrl, options)) {
                fetchedEntries.push({ kind: "fetched", url: canonicalUrl, package: id, from: "catalog" });
                return true;
            }
            await undo();
        }
        if (!failed) missingKeys.add(key);
        return false;
    };

    const packageJson = async (packageName: PackageName): Promise<PackageJson> => {
        await settled();
        ensureInitialized();
        const pkg = cache.packages[packageName];
        if (!pkg) throw new FcmError("PACKAGE_NOT_FOUND", `Package ${packageName} not found`);
        return structuredClone(pkg.packageJson);
    };

    const addTgzPackage = (config: TgzPackageConfig): Promise<PackageId> =>
        exclusive(() => restoring(() => addTgzPackageNow(config)));

    // Without the queue: resolveMissing calls it from inside its own turn and undoes it itself.
    const addTgzPackageNow = async (config: TgzPackageConfig): Promise<PackageId> => {
        const archivePath = Path.resolve(config.archivePath);
        const { npmPackagePath } = cacheRecordPaths(workingDir, packageManager, getCacheKeyPackages());
        await ensureDir(npmPackagePath);

        const { name, version } = await installTgzPackage(archivePath, npmPackagePath, packageManager, registry);

        pathPackageMeta.set(archivePath, { name, version });
        if (!packageSpecs.includes(archivePath)) {
            packageSpecs.push(archivePath);
        }

        await rebuildWithCurrentConfig();

        return { name, version };
    };

    const addLocalPackage = (config: LocalPackageConfig): Promise<PackageId> =>
        exclusive(() => restoring(() => addLocalPackageNow(config)));

    const addLocalPackageNow = async (config: LocalPackageConfig): Promise<PackageId> => {
        const normalizedConfig = {
            ...config,
            path: Path.resolve(config.path),
        };
        // Before the source is hashed: a missing folder is an install failure, not ENOENT.
        if (!(await fileExists(normalizedConfig.path))) {
            throw new FcmError("INSTALL_FAILED", `Local package folder not found: ${normalizedConfig.path}`);
        }

        const cacheKeyPart = await createLocalCacheKeyPart(normalizedConfig);
        const entry: LocalPackageEntry = {
            config: normalizedConfig,
            cacheKeyPart,
        };

        localPackages.set(normalizedConfig.path, entry);
        pathPackageMeta.set(normalizedConfig.path, {
            name: normalizedConfig.name,
            version: normalizedConfig.version,
        });

        await rebuildWithCurrentConfig();

        return { name: normalizedConfig.name, version: normalizedConfig.version };
    };

    const flushCache = async (): Promise<void> => {
        await flushCacheFromDisk(workingDir);
        if (initialized) {
            await destroy();
        }
    };

    const manager: CanonicalManager = {
        init,
        destroy,
        packages: getPackages,
        addPackages,
        addTgzPackage,
        addLocalPackage,
        flushCache,
        revision: () => revision,
        resolveEntry,
        resolve,
        read,
        searchEntries,
        search,
        smartSearch,
        getSearchParametersForResource,
        packageJson,
        report: (): ReportEntry[] => [...reportEntries, ...fetchedEntries],
    };
    // The chain asked in order: resources in memory, your own resolvers, the installed
    // packages (src/chain.ts). Without either, the manager itself.
    const chain = [...(config.resources ? [createMemoryManager(config.resources)] : []), ...(config.resolvers ?? [])];
    return chain.length > 0 ? chainManagers(...chain, manager) : manager;
};
