import { createHash } from "node:crypto";
import * as afs from "node:fs/promises";
import * as Path from "node:path";
import { FcmError, isMissingFile } from "./errors.js";
import { createReferenceManager, type ReferenceManager } from "./reference.js";
import type { CacheData, CacheKey, IndexCache, PackageIndexMode, PackageInfo, PackageManager } from "./types/index.js";

export interface ExtendedCache extends IndexCache {
    referenceManager: ReferenceManager;
}

// The list as it is written, not sorted: which version of a dependency two packages share is
// installed depends on which of them is reached first, so the same packages in another order
// are another record.
export const computeCacheKey = (packageManager: PackageManager, packages: string[]): CacheKey => {
    const content = JSON.stringify({ packageManager, packages });
    const hash = createHash("sha256").update(content).digest("hex");
    return hash as CacheKey;
};

/**
 * The settings a record depends on, as one more part of its key. The registry is named by
 * where the packages come from, without who asks: a user name, a password, a query or a
 * fragment of the url is not written into the key.
 */
export const settingsKeyPart = (settings: {
    registry: string;
    packageIndex: PackageIndexMode;
    skipLocalDependencyInstall: boolean;
}): string => {
    let url: URL;
    try {
        url = new URL(settings.registry);
    } catch (error) {
        throw new FcmError("INVALID_CONFIG", "Config.registry is not a url", { cause: error });
    }
    url.username = "";
    url.password = "";
    // A token may ride in the query (?token=…) or the fragment as well: neither names where
    // the packages come from.
    url.search = "";
    url.hash = "";
    return JSON.stringify({
        type: "settings",
        registry: url.href,
        packageIndex: settings.packageIndex,
        skipLocalDependencyInstall: settings.skipLocalDependencyInstall,
    });
};

/** Records written before `indexEntry` patches became per-run have them baked in and would
 *  read as raw. Versioning the name retires those; the installed closure beside them is reused. */
const CACHE_INDEX_FILE = "index.v2.json";

const cacheRecordPathsFromKey = (pwd: string, cacheKey: CacheKey) => {
    const cacheRecordPath = Path.join(pwd, cacheKey);
    // Relative to the current folder when `pwd` is relative; as it is when absolute.
    const npmPackagePath = Path.resolve(cacheRecordPath, "node");
    const npmRootPackageJsonFile = Path.join(npmPackagePath, "package.json");
    const cacheIndexFile = Path.join(cacheRecordPath, CACHE_INDEX_FILE);
    return { cacheKey, cacheRecordPath, cacheIndexFile, npmPackagePath, npmRootPackageJsonFile };
};

export const cacheRecordPaths = (pwd: string, packageManager: PackageManager, packages: string[]) => {
    const cacheKey = computeCacheKey(packageManager, packages);
    return cacheRecordPathsFromKey(pwd, cacheKey);
};

export const calculatePackageLockHash = async (npmPackagePath: string): Promise<string | undefined> => {
    const lockFiles = ["package-lock.json", "bun.lock", "bun.lockb"];
    for (const lockFile of lockFiles) {
        const lockPath = Path.join(npmPackagePath, lockFile);
        try {
            const content = await afs.readFile(lockPath);
            return createHash("sha256").update(content).digest("hex");
        } catch (error) {
            // Only "not there" sends us to the next lock file; any other failure is one.
            if (!isMissingFile(error)) {
                throw new FcmError("CACHE_FAILED", `Cannot read ${lockPath}`, { cause: error });
            }
        }
    }
    return undefined;
};

/**
 * A record keyed by what packages say — a package name, a canonical url. It inherits nothing:
 * `constructor` or `__proto__` asked of it is a key that is not there, not a function of
 * `Object`.
 */
export const bare = <T>(from?: Record<string, T>): Record<string, T> =>
    Object.assign(Object.create(null) as Record<string, T>, from);

export const createCacheRecord = (): ExtendedCache => {
    return {
        entries: bare(),
        packages: bare(),
        references: bare(),
        referenceManager: createReferenceManager(),
    };
};

/** The cache index of this key, or undefined when there is none. A file that is there but cannot
 *  be read or is not JSON is a failure (CACHE_FAILED): `flushCache()` removes it. */
export const loadCacheRecordFromDisk = async (pwd: string, cacheKey: CacheKey): Promise<CacheData | undefined> => {
    const { cacheIndexFile } = cacheRecordPathsFromKey(pwd, cacheKey);
    let content: string;
    try {
        content = await afs.readFile(cacheIndexFile, "utf-8");
    } catch (error) {
        if (isMissingFile(error)) return undefined;
        throw new FcmError("CACHE_FAILED", `Cannot read the cache index ${cacheIndexFile}`, { cause: error });
    }
    try {
        return JSON.parse(content) as CacheData;
    } catch (error) {
        throw new FcmError(
            "CACHE_FAILED",
            `The cache index ${cacheIndexFile} is not JSON; flushCache() removes the cache`,
            { cause: error },
        );
    }
};

const writeCacheReadme = async (
    pwd: string,
    cacheKey: CacheKey,
    packageManager: PackageManager,
    packages: PackageInfo[],
): Promise<void> => {
    const readmePath = Path.join(pwd, "README.md");
    let existing = "";
    try {
        existing = await afs.readFile(readmePath, "utf-8");
    } catch (error) {
        if (!isMissingFile(error)) {
            throw new FcmError("CACHE_FAILED", `Cannot read ${readmePath}`, { cause: error });
        }
    }

    if (existing.includes(`\`${cacheKey}\``)) return;

    const lines: string[] = [];
    if (existing === "") {
        lines.push("# FHIR Canonical Manager Cache", "");
    }
    lines.push(`- \`${cacheKey}\` (${packageManager})`);
    const sorted = packages.map((p) => `${p.id.name}@${p.id.version}`).toSorted();
    if (sorted.length === 0) {
        lines.push("    - _no packages_");
    } else {
        for (const pkg of sorted) {
            lines.push(`    - ${pkg}`);
        }
    }

    const prefix = existing === "" ? "" : existing.replace(/\n*$/, "\n");
    await afs.writeFile(readmePath, `${prefix}${lines.join("\n")}\n`);
};

export const saveCacheRecordToDisk = async (
    cache: ExtendedCache,
    pwd: string,
    packageManager: PackageManager,
    packages: string[],
): Promise<void> => {
    const cacheKey = computeCacheKey(packageManager, packages);
    const cacheData: CacheData = {
        entries: cache.entries,
        packages: cache.packages,
        references: cache.referenceManager.getAllReferences(),
    };
    const { cacheIndexFile, cacheRecordPath, npmPackagePath } = cacheRecordPathsFromKey(pwd, cacheKey);
    cacheData.packageLockHash = await calculatePackageLockHash(npmPackagePath);
    cacheData.cacheKey = cacheKey;
    await afs.mkdir(cacheRecordPath, { recursive: true });
    await writeCacheReadme(pwd, cacheKey, packageManager, Object.values(cache.packages));
    await afs.writeFile(cacheIndexFile, JSON.stringify(cacheData, null, 2));
};

/** The folders of a working directory beside the cache records: the archives kept
 *  (`<sha256>.tgz`), the local folders kept (`<sha256>/`), the archives `resolveMissing` fetched. */
export const ARCHIVES_DIR = "archives";
export const LOCALS_DIR = "locals";
export const FETCHED_DIR = "resolve-missing";

// A cache record is a folder named by its key, as the manager writes it (lower case).
const RECORD_NAME = /^[a-f0-9]{64}$/;

// What is in a folder. No folder: nothing.
const entriesOf = async (dir: string): Promise<import("node:fs").Dirent[]> => {
    try {
        return await afs.readdir(dir, { withFileTypes: true });
    } catch (error) {
        if (isMissingFile(error)) return [];
        throw new FcmError("CACHE_FAILED", `Cannot read the cache folder ${dir}`, { cause: error });
    }
};

// What `path` itself is — a link is a link, not what it points to. Nothing there: undefined.
const itselfAt = async (path: string): Promise<import("node:fs").Stats | undefined> => {
    try {
        return await afs.lstat(path);
    } catch (error) {
        if (isMissingFile(error)) return undefined;
        throw new FcmError("CACHE_FAILED", `Cannot read ${path}`, { cause: error });
    }
};

// Where `path` really is, links followed. Nothing there: undefined.
const reallyAt = async (path: string): Promise<string | undefined> => {
    try {
        return await afs.realpath(path);
    } catch (error) {
        if (isMissingFile(error)) return undefined;
        throw new FcmError("CACHE_FAILED", `Cannot read ${path}`, { cause: error });
    }
};

// Every path a path goes through on the way to where it really is: itself, and — for each
// link in it, the last name or any folder above it — the path that link gives, down to the
// real one. Read link by link, because each of them has to stay for the path to be read
// again. It stops at a name that is not there, and at a path it has already been at (links
// in a circle).
const waysTo = async (path: string): Promise<string[]> => {
    const ways = [path];
    for (let current = path; ; ) {
        const { root } = Path.parse(current);
        const names = current.slice(root.length).split(Path.sep).filter(Boolean);
        let next: string | undefined;
        let at = root;
        for (const [i, name] of names.entries()) {
            at = Path.join(at, name);
            const itself = await itselfAt(at);
            if (!itself) return ways;
            if (!itself.isSymbolicLink()) continue;
            let target: string;
            try {
                target = await afs.readlink(at);
            } catch (error) {
                throw new FcmError("CACHE_FAILED", `Cannot read ${at}`, { cause: error });
            }
            next = Path.resolve(Path.dirname(at), target, ...names.slice(i + 1));
            break;
        }
        if (!next || ways.includes(next)) return ways;
        ways.push(next);
        current = next;
    }
};

// The README lists the records that are there: a record whose folder is gone is not listed.
// Read from the directory and not from what a call removed, so a call that failed half-way is
// put right by the next one. A record is its line and the package lines the manager wrote
// under it (`    - …`); any other line is left as it is. A README that is a link is not
// written through.
const forgetInReadme = async (root: string): Promise<void> => {
    const readmePath = Path.join(root, "README.md");
    if (!(await itselfAt(readmePath))?.isFile()) return;
    let existing: string;
    try {
        existing = await afs.readFile(readmePath, "utf-8");
    } catch (error) {
        throw new FcmError("CACHE_FAILED", `Cannot read ${readmePath}`, { cause: error });
    }
    const kept: string[] = [];
    let dropping = false;
    for (const line of existing.split("\n")) {
        const record = /^- `([a-f0-9]{64})`/.exec(line);
        if (record) dropping = !(await itselfAt(Path.join(root, record[1] as string)))?.isDirectory();
        else if (!/^ {4}- /.test(line)) dropping = false;
        if (!dropping) kept.push(line);
    }
    const next = kept.join("\n");
    if (next === existing) return;
    try {
        await afs.writeFile(readmePath, next);
    } catch (error) {
        throw new FcmError("CACHE_FAILED", `Cannot write ${readmePath}`, { cause: error });
    }
};

/**
 * Removes from a working directory what `live` (absolute paths) does not name: the cache records
 * (folders named by 64 hex characters), and everything in the folders of kept archives, kept
 * local folders and fetched archives. These names are the manager's; nothing else in the
 * directory is touched. A path that is named, or that holds something named (a package of the
 * list that lies inside one of these folders), stays — named by its own path or through a link
 * to it. A link in place of a record or of one of the three folders is not followed: nothing is
 * removed through it. Returns the absolute paths
 * removed, sorted. No working directory: nothing to do; a folder or file that cannot be removed
 * is a failure (CACHE_FAILED) that names it.
 */
export const pruneWorkingDir = async (workingDir: string, live: ReadonlySet<string>): Promise<string[]> => {
    const root = Path.resolve(workingDir);
    const found: string[] = [];
    for (const entry of await entriesOf(root)) {
        if (entry.isDirectory() && RECORD_NAME.test(entry.name)) found.push(Path.join(root, entry.name));
    }
    for (const folder of [ARCHIVES_DIR, LOCALS_DIR, FETCHED_DIR]) {
        const dir = Path.join(root, folder);
        if (!(await itselfAt(dir))?.isDirectory()) continue;
        for (const entry of await entriesOf(dir)) found.push(Path.join(dir, entry.name));
    }
    // A path may be named through links (a package added by a link to a folder that lies
    // here, or by a link to a link; a working directory reached through a link): what is
    // named is also every path on the way to where it really is, and what is found is also
    // where it really is in the real directory.
    const names = new Set<string>();
    for (const one of live) {
        for (const way of await waysTo(one)) names.add(way);
    }
    const realRoot = (await reallyAt(root)) ?? root;
    const namedAs = (path: string): boolean => {
        if (names.has(path)) return true;
        const within = path + Path.sep;
        for (const one of names) if (one.startsWith(within)) return true;
        return false;
    };
    const named = (path: string): boolean => namedAs(path) || namedAs(Path.join(realRoot, Path.relative(root, path)));
    const removed: string[] = [];
    let failure: FcmError | undefined;
    for (const path of found.filter((path) => !named(path)).sort()) {
        try {
            await afs.rm(path, { recursive: true, force: true });
            removed.push(path);
        } catch (error) {
            failure = new FcmError("CACHE_FAILED", `Cannot remove ${path}`, { cause: error });
            break;
        }
    }
    // What was removed is removed, whether or not all of it could be.
    if (failure) {
        await forgetInReadme(root).catch(() => undefined);
        throw failure;
    }
    await forgetInReadme(root);
    return removed;
};

/** Removes every cache record of the working directory. No working directory: nothing to do; a
 *  folder or file that cannot be removed is a failure (CACHE_FAILED). */
export const flushCache = async (workingDir: string): Promise<void> => {
    let entries: import("node:fs").Dirent[];
    try {
        entries = await afs.readdir(workingDir, { withFileTypes: true });
    } catch (error) {
        if (isMissingFile(error)) return;
        throw new FcmError("CACHE_FAILED", `Cannot read the cache folder ${workingDir}`, { cause: error });
    }
    try {
        for (const entry of entries) {
            if (entry.isDirectory() && /^[a-f0-9]{64}$/i.test(entry.name)) {
                await afs.rm(Path.join(workingDir, entry.name), { recursive: true, force: true });
            }
        }
        await afs.rm(Path.join(workingDir, "README.md"), { force: true });
    } catch (error) {
        throw new FcmError("CACHE_FAILED", `Cannot remove the cache in ${workingDir}`, { cause: error });
    }
};
