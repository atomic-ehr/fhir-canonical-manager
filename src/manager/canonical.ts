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
import { detectPackageManager, installPackages, readPatchedPackageJson } from "../package.js";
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
import { isAddressSpec, isPathSpec, normalizePackageSpec, parsePackageRef, tagOf } from "./package-spec.js";

/**
 * Resolve the effective `packageIndex` mode, translating the deprecated
 * `ignorePackageIndex` boolean. Throws if both are set.
 */
const packageIndexModeOf = (config: Config): PackageIndexMode => {
    // No deprecated flag → just use packageIndex (default "use").
    if (config.ignorePackageIndex === undefined) return config.packageIndex ?? "use";

    if (config.packageIndex !== undefined) {
        throw new FcmError(
            "INVALID_CONFIG",
            "Cannot set both `packageIndex` and the deprecated `ignorePackageIndex`. Use `packageIndex` only.",
        );
    }
    return config.ignorePackageIndex ? "regenerate" : "use";
};

const resolvePackageIndexMode = (config: Config): PackageIndexMode => {
    const mode = packageIndexModeOf(config);
    if (config.ignorePackageIndex !== undefined) {
        console.warn(
            '`ignorePackageIndex` is deprecated; use `packageIndex` instead ("regenerate" replaces `true`, "use" replaces `false`).',
        );
    }
    return mode;
};

/** A diagnostics sink plus the backing entries array exposed via `report()`. */
type CatalogEntry = { name: string; version: string; fhirVersion?: string; url?: string };

// The core packages are never fetched this way: a run states its core.
const CORE_PACKAGE = /^hl7\.fhir\.r\d+b?\.(core|expansions|elements)$/;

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

export const createCanonicalManager = (config: Config): CanonicalManager => {
    // Where the manager works, as it was named when the manager was made: a relative path is
    // of the current folder of that moment, whatever the current folder is later.
    const workingDir = Path.resolve(config.workingDir);
    const packageSpecs = [...(config.packages ?? [])].map(normalizePackageSpec);
    // A misspelt mode is an error when the manager is made, not the default.
    const choiceSettings = checkedChoice(config.choice);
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
    const packageManager = config.packageManager ?? detectPackageManager();
    if (!packageManager) {
        throw new FcmError(
            "NO_PACKAGE_MANAGER",
            "No package manager found. Please install bun or npm, or set Config.packageManager.",
        );
    }
    const getCacheKeyPackages = () => {
        const localParts = Array.from(localPackages.values()).map((entry) => {
            if (!entry.read) {
                throw new FcmError("CACHE_FAILED", `The local package ${entry.config.path} was not read by a build`);
            }
            return entry.read.cacheKeyPart;
        });
        const archiveParts = Array.from(archives, ([path, { hash }]) => JSON.stringify({ type: "tgz", path, hash }));
        // What is installed and indexed depends on these as much as on the list: the same list
        // under another registry, another index mode or with the dependencies of the local
        // packages left out is another record. Patches are functions and are not here — a record
        // is checked against them when it is read (areCachedManifestsCurrent, the index patches
        // run per manager).
        const settings = settingsKeyPart({
            registry,
            packageIndex: packageIndexModeOf(config),
            skipLocalDependencyInstall: config.skipLocalDependencyInstall === true,
        });
        const tagParts = Array.from(tags, ([tag, version]) => JSON.stringify({ type: "tag", tag, version }));
        return [...packageSpecs, ...localParts, ...archiveParts, ...tagParts, settings];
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
    // The default is for a registry that is not named. One named and empty is an error, not
    // the public registry taken without a word.
    let registry = DEFAULT_REGISTRY;
    if (config.registry !== undefined) {
        if (typeof config.registry !== "string" || config.registry.trim() === "") {
            throw new FcmError("INVALID_CONFIG", "Config.registry is empty — name a registry or leave it out");
        }
        registry = config.registry.endsWith("/") ? config.registry : `${config.registry}/`;
    }

    // The index. Never changed where it stands: a build fills a record of its own and puts it
    // in place whole, a drop puts an empty one — a build that fails leaves nothing behind.
    let cache = createCacheRecord();
    let initialized = false;
    // Grows each time the index is built or dropped — every change of what is answered goes
    // through one of the two (CanonicalManager.revision).
    let revision = 0;
    // What can be computed again from the index: kept in the cache (the one given or the
    // manager's own), under keys of this manager, and forgotten whenever the index changes.
    const searchParameters = cacheOf(config.cache, "CanonicalManager").namespace<SearchParameter[]>(
        "fcm.searchParameters",
        { max: SEARCH_PARAMETERS_KEPT },
    );
    const kept = ownKeys(randomUUID());
    // At once, and a list being read meanwhile is not kept: it is of the index that was.
    const forgetComputed = (): void => void searchParameters.deleteWhere(kept.mine);

    // What the index in place said while it was built, and what reading from it has said
    // since. A build fills a list of its own: it is put in place with its index, never before.
    let reportEntries: ReportEntry[] = [];
    // The cache key of the index in place: its list of packages and their bytes.
    let keyInPlace: string | undefined;
    // What resolveMissing installed: kept across rebuilds (a new index has a new report).
    const fetchedEntries: ReportEntry[] = [];
    const failedFetch = (url: string, pkg: { name: string; version: string } | undefined, reason: string): void => {
        fetchedEntries.push({ kind: "fetch-failed", url, ...(pkg ? { package: pkg } : {}), reason });
    };
    // A question resolveMissing could not answer (url + version + package + context): not asked again.
    const missingKeys = new Set<string>();
    let installsLeft = config.resolveMissing?.maxInstalls ?? 10;
    // The index changes one change at a time — init, destroy, flushCache, a package added, an
    // install of resolveMissing; readers wait while one runs.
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

    const installConfiguredLocalPackages = async (npmPackagePath: string, report: PatchReportSink): Promise<void> => {
        const skipDependencyInstall = config.skipLocalDependencyInstall === true;
        for (const entry of localPackages.values()) {
            if (!entry.read) {
                throw new FcmError("CACHE_FAILED", `The local package ${entry.config.path} was not read by a build`);
            }
            await installLocalFolder({ ...entry.config, path: entry.read.kept }, npmPackagePath);
            if (!skipDependencyInstall && entry.config.dependencies && entry.config.dependencies.length > 0) {
                const sources = await Promise.all(
                    entry.config.dependencies.map((dependency) => sourceOf(dependency.trim(), npmPackagePath)),
                );
                await installPackages(sources, npmPackagePath, packageManager, registry, {
                    patches: effectivePatches.packageJson,
                    report,
                });
            }
        }
    };

    // A local folder is a folder someone edits: each build reads it again. It is copied, and the
    // copy is what is hashed and what is installed — the key names the files of the index.
    const readLocalPackages = async (): Promise<void> => {
        for (const entry of localPackages.values()) {
            const { hash, kept } = await keepLocal(workingDir, entry.config.path);
            entry.read = { kept, cacheKeyPart: localCacheKeyPart(entry.config, hash) };
        }
    };

    const ensureInitialized = (): void => {
        if (!initialized) {
            throw new FcmError("NOT_INITIALIZED", "CanonicalManager not initialized. Call init() first.");
        }
    };

    // The packages changed: the index over them is built beside the one in place and takes
    // its place only when it is whole. A build that fails changes nothing.
    const rebuildWithCurrentConfig = async (): Promise<void> => {
        const built = await build();
        if (built !== IN_PLACE) put(built);
        await noteWhatMoved();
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
    const sourceOf = async (spec: string, npmPackagePath: string): Promise<string> => {
        const tag = tagIn(spec);
        const version = tag && tags.get(tag.named);
        if (tag && version !== undefined) return `${tag.name}@${version}`;
        const archive = archives.get(spec);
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
            return fromInstallFolder(npmPackagePath, await keepArchive(workingDir, live, archive.hash));
        }
        throw new FcmError(
            "INSTALL_FAILED",
            `The copy kept of the archive ${spec} is ${kept ? "changed" : "missing"} (${archive.kept}) and the file at the path is not those bytes: add the archive again`,
        );
    };
    const installSources = (npmPackagePath: string): Promise<string[]> =>
        Promise.all(packageSpecs.map((spec) => sourceOf(spec, npmPackagePath)));

    // A path to an archive in the list of packages (Config.packages, addPackages) is an archive
    // added: named by its manifest, its bytes kept and part of the cache key. A folder, or a
    // path with nothing at it, is left to the installer. One named `again` (addPackages) is
    // read again: replaced under its path, it is another package set.
    const adoptListedArchives = async (again?: ReadonlySet<string>): Promise<void> => {
        for (const spec of packageSpecs) {
            if (!isPathSpec(spec)) continue;
            const known = archives.has(spec);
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
            pathPackageMeta.set(spec, id);
            archives.set(spec, { hash, kept: await keepArchive(workingDir, bytes, hash) });
        }
    };
    // The dependencies of the local packages that are installed, as the installer is given them.
    const dependenciesInstalled = (): string[] =>
        config.skipLocalDependencyInstall === true
            ? []
            : Array.from(localPackages.values()).flatMap((entry) =>
                  (entry.config.dependencies ?? []).map((dependency) => dependency.trim()),
              );

    // A name that moves — an address, a tag of the registry — is asked once: what it was then
    // is what the cache key names and what is installed, and it is written down in the working
    // directory when the index over it is in place (noteWhatMoved), so a later manager builds
    // the same list without asking. One named `again` (addPackages, addLocalPackage) is asked
    // again. A name of the registry that is not a package reference is an error here, before
    // a folder is made for the list.
    const settleMoving = async (again?: ReadonlySet<string>): Promise<void> => {
        // dropCache: nothing kept on disk is loaded.
        const noted = <T>(read: () => Promise<T | undefined>): Promise<T | undefined> =>
            config.dropCache === true ? Promise.resolve(undefined) : read();
        const named = new Set([...packageSpecs, ...dependenciesInstalled()]);
        const tagsNamed = new Map<string, { name: string; tag: string; anew: boolean }>();
        for (const spec of named) {
            const tag = tagIn(spec);
            if (!tag) continue;
            const anew = again?.has(spec) === true || tagsNamed.get(tag.named)?.anew === true;
            tagsNamed.set(tag.named, { name: tag.name, tag: tag.tag, anew });
        }
        // What is not named any more (a local package added again with other dependencies) is
        // not part of the key: the same list is the same record, whatever was named before.
        for (const tag of tags.keys()) {
            if (!tagsNamed.has(tag)) tags.delete(tag);
        }
        for (const spec of Array.from(archives.keys()).filter(isAddressSpec)) {
            if (named.has(spec)) continue;
            archives.delete(spec);
            pathPackageMeta.delete(spec);
        }
        for (const spec of named) {
            if (!isAddressSpec(spec)) continue;
            const anew = again?.has(spec) === true;
            if (archives.has(spec) && !anew) continue;
            const before = anew ? undefined : await noted(() => archiveOfAddress(workingDir, spec));
            if (before !== undefined) {
                const kept = Path.resolve(workingDir, ARCHIVES_DIR, `${before}.tgz`);
                const bytes = await readOrMissing(kept);
                // Only while the copy is there and is those bytes; else the address is asked.
                if (bytes && sha256(bytes) === before) {
                    pathPackageMeta.set(spec, packageOfBytes(bytes, kept).id);
                    archives.set(spec, { hash: before, kept });
                    continue;
                }
            }
            const bytes = await bytesOfAddress(spec);
            const { id, hash } = packageOfBytes(bytes, namedAddress(spec));
            pathPackageMeta.set(spec, id);
            archives.set(spec, { hash, kept: await keepArchive(workingDir, bytes, hash) });
            unwritten.add(spec);
        }
        // A tag is one, however many times and however it is named (`name`, `name@latest`):
        // named again in one place, it is another version in every place.
        for (const [tagNamed, { name, tag, anew }] of tagsNamed) {
            if (tags.has(tagNamed) && !anew) continue;
            const before = anew ? undefined : await noted(() => versionOfTagNoted(workingDir, registry, name, tag));
            if (before === undefined) unwritten.add(tagNamed);
            tags.set(tagNamed, before ?? (await versionOfTag(registry, name, tag)));
        }
    };
    // Only what this change asked, and only after the index over it is in place: a build that
    // failed writes nothing down, and what another manager over this directory asked since is
    // not written over by what this one has had all along. An answer is a file of its own.
    const noteWhatMoved = async (): Promise<void> => {
        for (const asked of unwritten) {
            const archive = archives.get(asked);
            const version = tags.get(asked);
            if (archive) await noteAddress(workingDir, asked, archive.hash);
            const tag = version === undefined ? undefined : tagIn(asked);
            if (tag && version !== undefined) await noteTag(workingDir, registry, tag.name, tag.tag, version);
            unwritten.delete(asked);
        }
    };
    const packageRefToPackageMeta = async () => {
        ensureInitialized();

        const res: Record<string, PackageId> = {};

        const getMetaForRef = (pkgRef: string): PackageId | undefined => {
            if (pathPackageMeta.has(pkgRef)) {
                return pathPackageMeta.get(pkgRef);
            }

            // Not asked (a dependency that is not installed): nothing says what package it is.
            if (isAddressSpec(pkgRef) || isPathSpec(pkgRef)) return undefined;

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
    const build = async (): Promise<Built | typeof IN_PLACE> => {
        const said: ReportEntry[] = [];
        const report: PatchReportSink = (entry) => {
            said.push(entry);
        };

        // Validate + resolve up front so the both-set error / deprecation fires regardless of cache state.
        const packageIndexMode = resolvePackageIndexMode(config);
        if (config.ignorePackageIndex !== undefined) {
            report({
                kind: "deprecation",
                message: "`ignorePackageIndex` is deprecated; use `packageIndex`.",
            });
        }

        await adoptListedArchives();
        await settleMoving();
        await readLocalPackages();
        await ensureDir(workingDir);
        // dropCache: nothing kept on disk is loaded. Only a manager built from nothing removes
        // the records — under an index in place that would take away the files it reads; there
        // the record of the new list is not loaded and its folder is installed again.
        const dropCache = config.dropCache === true;
        if (dropCache && !initialized) {
            await flushCacheFromDisk(workingDir);
        }
        const { cacheKey, npmPackagePath } = cacheRecordPaths(workingDir, packageManager, getCacheKeyPackages());
        if (initialized && cacheKey === keyInPlace) return IN_PLACE;

        const cachedData = dropCache ? undefined : await loadCacheRecordFromDisk(workingDir, cacheKey);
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
            next.entries = bare(cachedData.entries);
            next.packages = bare(cachedData.packages);
            Object.entries(cachedData.references).forEach(([id, metadata]) => {
                next.referenceManager.set(id, metadata);
            });
        } else {
            await installPackages(await installSources(npmPackagePath), npmPackagePath, packageManager, registry, {
                patches: effectivePatches.packageJson,
                report,
            });
            await installConfiguredLocalPackages(npmPackagePath, report);
            // A manager with no packages yet (resolveMissing fills it) has nothing installed.
            await ensureDir(nodeModulesPath);
            await loadPackagesIntoCache(next, npmPackagePath, {
                packageIndexMode,
                patches: effectivePatches,
                report,
            });
            await saveCacheRecordToDisk(next, workingDir, packageManager, getCacheKeyPackages());
        }

        applyIndexEntryPatches(next, effectivePatches.indexEntry, report);
        return { record: next, said, key: cacheKey };
    };

    // In one step, with nothing awaited in between: the index, its report, that it is there,
    // its number.
    const put = (built: Built): void => {
        cache = built.record;
        reportEntries = built.said;
        keyInPlace = built.key;
        forgetComputed();
        initialized = true;
        revision += 1;
    };

    // Without the queue: for a change that is already in it.
    const initNow = async (): Promise<Record<string, PackageId>> => {
        if (!initialized) {
            const built = await build();
            // Not initialized: there is no index in place for a build to be.
            if (built !== IN_PLACE) put(built);
            await noteWhatMoved();
        }
        return packageRefToPackageMeta();
    };
    const init = (): Promise<Record<string, PackageId>> => exclusive(() => restoring(initNow));

    const destroyNow = (): void => {
        cache = createCacheRecord();
        keyInPlace = undefined;
        forgetComputed();
        // The report explains the index being torn down.
        reportEntries = [];
        initialized = false;
        revision += 1;
    };
    const destroy = (): Promise<void> => exclusive(async () => destroyNow());

    const getPackages = async (): Promise<PackageId[]> => {
        await settled();
        ensureInitialized();
        return Object.values(cache.packages).map((p: PackageInfo) => ({ ...p.id }));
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
    const standing = (): Standing => ({
        specs: [...packageSpecs],
        metas: new Map(pathPackageMeta),
        archives: new Map(archives),
        tags: new Map(tags),
        locals: new Map(Array.from(localPackages, ([path, entry]) => [path, { ...entry }])),
        record: cache,
        key: keyInPlace,
        said: reportEntries,
        ready: initialized,
    });
    // Nothing is built here, so nothing can fail: the lists are the ones before, and the index
    // before is put back as it was — a new revision only when another one had taken its place.
    const putBack = (before: Standing): void => {
        packageSpecs.splice(0, packageSpecs.length, ...before.specs);
        pathPackageMeta.clear();
        for (const [key, meta] of before.metas) pathPackageMeta.set(key, meta);
        archives.clear();
        for (const [key, archive] of before.archives) archives.set(key, archive);
        tags.clear();
        for (const [key, version] of before.tags) tags.set(key, version);
        // What the change asked goes with it.
        unwritten.clear();
        localPackages.clear();
        for (const [key, entry] of before.locals) localPackages.set(key, entry);
        if (cache === before.record && initialized === before.ready) return;
        cache = before.record;
        keyInPlace = before.key;
        reportEntries = before.said;
        forgetComputed();
        initialized = before.ready;
        revision += 1;
    };

    // A change of the packages is whole or it is nothing: one that fails leaves the lists and
    // the index as they were, and its error is the error thrown.
    const restoring = async <T>(change: () => Promise<T>): Promise<T> => {
        const before = standing();
        try {
            return await change();
        } catch (error) {
            putBack(before);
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
        for (const pkg of normalized) {
            if (!packageSpecs.includes(pkg)) packageSpecs.push(pkg);
        }
        // An archive named again is read again, as addTgzPackage reads it — and an address or
        // a tag is asked again: what is added is what it is now.
        const again = new Set(normalized);
        await adoptListedArchives(again);
        await settleMoving(again);

        if (!initialized) return initNow();

        // The same list and the same bytes build nothing (IN_PLACE).
        await rebuildWithCurrentConfig();
        return packageRefToPackageMeta();
    };

    type LookupOptions = { package?: string; version?: string; sourceContext?: SourceContext };

    // The index alone, with the filters of the question; nothing is installed here. One rule
    // for every manager (pick.ts; README, "Which entry answers"): a version asked for, else
    // the package of the reference, else everything it depends on, else everything loaded —
    // and among those the most recent version of the resource.
    // The index holds one version of a package. The package a reference is written in must
    // be that very version (another version's manifest would choose for it); a dependency edge
    // may be answered by the version the index holds.
    const packagesHeld: Packages = {
        dependenciesOf: (pkg) => {
            const info = cache.packages[pkg.name];
            if (!info || info.id.version !== pkg.version) return undefined;
            return (info.packageJson?.dependencies as Record<string, string> | undefined) ?? {};
        },
        versionsOf: (name) => {
            const info = cache.packages[name];
            return info ? [info.id.version] : [];
        },
    };
    // Where a package stands in the list its user wrote — what decides between two packages
    // that hold the same version of a url. A package that is there only as a dependency comes
    // after every package of the list.
    const nameOfSpec = (spec: string): string | undefined => {
        const known = pathPackageMeta.get(spec)?.name;
        if (known || isPathSpec(spec) || isAddressSpec(spec)) return known;
        return parsePackageRef(spec).name;
    };
    const listedOrder = (): OrderOf => {
        let names: (string | undefined)[] | undefined;
        return (pkg) => {
            if (!pkg) return Number.MAX_SAFE_INTEGER;
            names ??= [...packageSpecs.map(nameOfSpec), ...Array.from(localPackages.values(), (e) => e.config.name)];
            const at = names.indexOf(pkg.name);
            return at < 0 ? Number.MAX_SAFE_INTEGER : at;
        };
    };
    const choose = (canonicalUrl: string, options?: LookupOptions): Choice | undefined =>
        pickEntry(cache.entries[canonicalUrl] || [], options, packagesHeld, listedOrder());

    const lookupEntry = async (canonicalUrl: string, options?: LookupOptions): Promise<IndexEntry | undefined> =>
        choose(canonicalUrl, options)?.entry;

    // What there is to say about a choice is said once for the index it was made over.
    const choiceSaid = new WeakMap<ReportEntry[], Set<string>>();
    const sayOnce = (report: ReportEntry[], entry: ReportEntry): void => {
        const said = choiceSaid.get(report) ?? new Set<string>();
        choiceSaid.set(report, said);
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
        canonicalUrl: string,
        options?: LookupOptions,
    ): Promise<{ entry: IndexEntry; record: ExtendedCache; report: ReportEntry[] }> => {
        for (;;) {
            await settled();
            ensureInitialized();

            // A url that nothing loaded answers is looked for in the catalog; one that is loaded,
            // even outside the context of the reference, is answered from what is loaded.
            let found = choose(canonicalUrl, options);
            if (!found && config.resolveMissing && (await installMissingOnce(canonicalUrl, options))) {
                found = choose(canonicalUrl, options);
            }
            if (!found) {
                if ((cache.entries[canonicalUrl] || []).length === 0) {
                    throw new FcmError("NOT_FOUND", `Cannot resolve canonical URL: ${canonicalUrl}`);
                }
                throw new FcmError("NO_MATCH", `No matching resource found for ${canonicalUrl} with given options`);
            }
            // The index the choice was made over, and its report: settling may read files
            // (`several: "errorIfDifferent"` compares the candidates), and an index put meanwhile
            // is another one — its files may be gone, and what is said of this choice is not said
            // in its report. Only then the choice is made again, over the index in place.
            const record = cache;
            const report = reportEntries;
            let settledChoice: Awaited<ReturnType<typeof settleChoice>>;
            try {
                settledChoice = await settleChoice(canonicalUrl, options, found, choiceSettings, (entry) =>
                    contentIn(record, entry, report),
                );
            } catch (error) {
                await settled();
                if (record === cache) throw error;
                continue;
            }
            for (const entry of settledChoice.said) sayOnce(report, entry);
            return { entry: settledChoice.entry, record, report };
        }
    };

    const resolveEntry = async (canonicalUrl: string, options?: LookupOptions): Promise<IndexEntry> =>
        entryCopy((await chosen(canonicalUrl, options)).entry);

    const resolve = async (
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
            const { entry, record, report } = await chosen(canonicalUrl, options);
            try {
                return await contentIn(record, entry, report);
            } catch (error) {
                await settled();
                if (record === cache) throw error;
            }
        }
    };

    // The resource of an entry as its package holds it, patches applied. Nothing of the index
    // is written over it: its id is the id of the resource, and two packages that hold the
    // same resource hold the same JSON.
    // `said` is the report of that index: what a patch says of the resource is said there, not
    // in the report of an index put while the file was read.
    const contentIn = async (record: ExtendedCache, reference: Reference, said: ReportEntry[]): Promise<Resource> => {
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
            patched = applyPatches(effectivePatches.fhirResource, pkg, parsed, (entry) => {
                said.push(entry);
            });
        } catch (err) {
            throw new FcmError("READ_FAILED", `Failed to read resource: ${err}`, { cause: err });
        }
        return patched ?? parsed;
    };

    const read = async (reference: Reference): Promise<Resource> => {
        await settled();
        ensureInitialized();
        return contentIn(cache, reference, reportEntries);
    };

    type EntryFilter = { kind?: string; url?: string; type?: string; version?: string; package?: PackageId };

    // The entries of the index themselves, for the manager's own use.
    const entriesOf = (params: EntryFilter, record: ExtendedCache = cache): IndexEntry[] => {
        let results: IndexEntry[] = params.url
            ? (record.entries[params.url] ?? [])
            : Object.values(record.entries).flat();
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
        answer: (record: ExtendedCache, report: ReportEntry[]) => Promise<T>,
    ): Promise<T> => {
        for (;;) {
            await settled();
            ensureInitialized();
            const record = cache;
            try {
                return await answer(record, reportEntries);
            } catch (error) {
                // A change under way may be the reason (a flush removes the files before it
                // drops the index): wait for it, then see whether the index is still this one.
                await settled();
                if (record === cache) throw error;
            }
        }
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
    }): Promise<Resource[]> =>
        fromOneIndex((record, report) =>
            Promise.all(entriesOf(params, record).map((entry) => contentIn(record, entry, report))),
        );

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

    const searchParametersIn = (resourceType: string): Promise<SearchParameter[]> =>
        fromOneIndex(async (record, report) => {
            const found: SearchParameter[] = [];
            // By resourceType, not type: the `type` of a SearchParameter is the kind of the
            // parameter (token, string, …).
            for (const entry of entriesOf({}, record)) {
                if (entry.resourceType !== "SearchParameter") continue;
                const resource = await contentIn(record, entry, report);
                const bases = resource.base || [];
                if (Array.isArray(bases) && bases.includes(resourceType)) {
                    found.push(resource as unknown as SearchParameter);
                }
            }
            return found.sort((a, b) => (a.code || "").localeCompare(b.code || ""));
        });

    const getSearchParametersForResource = async (resourceType: string): Promise<SearchParameter[]> => {
        await settled();
        ensureInitialized();

        // Asked twice at once it is read once. The index dropped or built again while the list
        // is read forgets the key (forgetComputed): the list is the answer of the index it was
        // asked of, given to who asked, and not kept for the next one.
        const results = await searchParameters.getOrSet(kept.key(resourceType), () => searchParametersIn(resourceType));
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
        // The packages the package of the reference depends on come first, nearest first, in
        // the version it names (pick.ts); then the version asked for, then the newest.
        const closure = context ? dependencyClosure(context, packagesHeld).edges : [];
        const ranked = rankCandidates(candidates, closure, options?.version);

        const dir = Path.join(workingDir, FETCHED_DIR);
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
            const before = standing();
            const undo = async (): Promise<void> => {
                putBack(before);
                if (!fileBefore) await afs.rm(archivePath, { force: true });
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
        // Named by the archive itself; its bytes are kept as they are now, and the build installs
        // that copy, once, into the folder of the new list of packages.
        const { id, hash, bytes } = await packageOfTgz(archivePath);
        const kept = await keepArchive(workingDir, bytes, hash);

        pathPackageMeta.set(archivePath, id);
        archives.set(archivePath, { hash, kept });
        if (!packageSpecs.includes(archivePath)) {
            packageSpecs.push(archivePath);
        }

        await rebuildWithCurrentConfig();

        return { ...id };
    };

    const addLocalPackage = (config: LocalPackageConfig): Promise<PackageId> =>
        exclusive(() => restoring(() => addLocalPackageNow(config)));

    const addLocalPackageNow = async (config: LocalPackageConfig): Promise<PackageId> => {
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

        localPackages.set(normalizedConfig.path, entry);
        pathPackageMeta.set(normalizedConfig.path, {
            name: normalizedConfig.name,
            version: normalizedConfig.version,
        });
        // Its dependencies are named again with it: an address or a tag among them is asked.
        await settleMoving(new Set((normalizedConfig.dependencies ?? []).map((dependency) => dependency.trim())));

        await rebuildWithCurrentConfig();

        return { name: normalizedConfig.name, version: normalizedConfig.version };
    };

    // In the queue like every change: a flush in the middle of an install would take the
    // folder from under it.
    const flushCache = (): Promise<void> =>
        exclusive(async () => {
            await flushCacheFromDisk(workingDir);
            // "The catalog has nothing for this" is an answer kept too: a flush asks again. Not
            // in destroy — an install of resolveMissing rebuilds, and would forget in the middle.
            // maxInstalls is the limit of the manager and is not given back.
            missingKeys.clear();
            // What an address served and what a tag pointed at is forgotten with the records
            // (the file that holds it is removed with them): the next build asks again.
            for (const spec of Array.from(archives.keys()).filter(isAddressSpec)) {
                archives.delete(spec);
                pathPackageMeta.delete(spec);
            }
            tags.clear();
            if (initialized) destroyNow();
        });

    // What this manager names is what stays: the record of the index in place, the copies of
    // the archives and local folders of its list — and the packages of the list themselves,
    // where they are (an archive that was fetched, a path that lies inside the directory).
    // In the queue like every change: nothing of this manager is being built meanwhile.
    const prune = (): Promise<string[]> =>
        exclusive(async () => {
            ensureInitialized();
            const live = new Set<string>();
            if (keyInPlace) live.add(Path.resolve(workingDir, keyInPlace));
            for (const { kept } of archives.values()) live.add(kept);
            for (const entry of localPackages.values()) {
                live.add(entry.config.path);
                if (entry.read) live.add(entry.read.kept);
            }
            // Every archive added or fetched is in the list by its path.
            for (const spec of packageSpecs) {
                if (isPathSpec(spec)) live.add(spec);
            }
            return pruneWorkingDir(workingDir, live);
        });

    const manager: CanonicalManager = {
        init,
        destroy,
        packages: getPackages,
        addPackages,
        addTgzPackage,
        addLocalPackage,
        flushCache,
        prune,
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
    // The resources are a manager with the settings of this one: a choice among them is judged
    // as a choice among the packages is.
    const inMemory = config.resources
        ? [
              createMemoryManager({
                  packages: [{ ...MEMORY_PACKAGE, resources: memoryResourceList(config.resources) }],
                  ...(config.choice ? { choice: config.choice } : {}),
              }),
          ]
        : [];
    const chain = [...inMemory, ...(config.resolvers ?? [])];
    return chain.length > 0 ? chainManagers(...chain, manager) : manager;
};
