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

/** An address as it may be written into a key, a file or a message: where it points, without
 *  who asks. A token may ride in the query (?token=…) or the fragment as well as in the user
 *  name and the password: none of them names the place. */
export const addressWithoutCredentials = (address: URL): string => {
    const url = new URL(address);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
};

// Anything written scheme://… up to a space: a password may hold a quote, so a quote does not
// end an address (the text after the address, up to the space, is taken with it).
const ADDRESS_IN_TEXT = /[a-z][a-z0-9+.-]*:\/\/\S+/gi;

/** A text that is shown or thrown — a reference that is not one, the output of a package
 *  manager — with every address in it written without who asks. An address that cannot be
 *  read is left out whole. */
export const textWithoutCredentials = (text: string): string =>
    text.replace(ADDRESS_IN_TEXT, (address) => {
        try {
            return addressWithoutCredentials(new URL(address));
        } catch {
            return "(an address)";
        }
    });

/**
 * A package reference that is not one, as an error names it. It may be an address with a user
 * and a token that only failed to be a reference (a space before it, another scheme), or a
 * text with one somewhere in it — so it is shown as it was given only when nothing in it can
 * name who asks (no `:` — no scheme, no `user:password`), shown without who asks when the
 * whole of it is one address, and not shown otherwise: a text is never cut into the part
 * that is safe and the part that is not.
 */
export const namedReference = (reference: string): string => {
    if (!reference.includes(":")) return JSON.stringify(reference);
    const trimmed = reference.trim();
    // `scheme://…` only: `someone:secret@host` reads as a url too, of the scheme `someone:`,
    // and none of it is a user or a password to a URL.
    if (/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(trimmed)) {
        try {
            return JSON.stringify(addressWithoutCredentials(new URL(trimmed)));
        } catch {
            // Not an address either.
        }
    }
    return "(not shown: it may hold a user name and a password)";
};

/** What failed below — a fetch, the reading of an answer — as the cause of an error: what it
 *  said, with every address written without who asks. Not the error itself: the error of a
 *  fetch that did not connect holds the address it asked (`path`), the query with it. */
export const saidWithoutCredentials = (error: unknown): Error =>
    new Error(textWithoutCredentials(error instanceof Error ? error.message : String(error)));

// A user name and a password are written into an address percent-encoded. They are decoded
// the way a fetch decodes them: a `%` that is not followed by two hex digits is a `%`
// (decodeURIComponent throws on it).
const percentDecoded = (text: string): Buffer =>
    Buffer.from(
        text.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))),
        "latin1",
    );

/** The user name and the password of an address as a Basic authorization holds them
 *  (base64 of `user:password`), or undefined when the address has neither. */
export const basicCredentials = (address: URL): string | undefined =>
    address.username || address.password
        ? Buffer.concat([
              percentDecoded(address.username),
              Buffer.from(":"),
              percentDecoded(address.password),
          ]).toString("base64")
        : undefined;

/** True when an address holds who asks, or may: a user name, a password, a query, a fragment. */
export const addressNamesWhoAsks = (address: URL): boolean =>
    address.username !== "" || address.password !== "" || address.search !== "" || address.hash !== "";

/** The registry with a path that ends with `/` — the names of the packages are added to it.
 *  The slash goes to the end of the path, before a query or a fragment (`…/pkgs?token=…`). */
export const registryWithSlash = (registry: string): string => {
    const after = registry.search(/[?#]/);
    const path = after < 0 ? registry : registry.slice(0, after);
    return path.endsWith("/") ? registry : `${path}/${registry.slice(path.length)}`;
};

export const registryUrl = (registry: string): URL => {
    let url: URL | undefined;
    try {
        url = new URL(registry);
    } catch {
        // No cause: the error of URL holds what it was given (`input`), the user and the
        // password with it.
    }
    // `someone:secret@host` reads as a url of the scheme `someone:` — it is not a registry,
    // and nothing of it can be written without who asks.
    if (url?.protocol !== "http:" && url?.protocol !== "https:") {
        throw new FcmError("INVALID_CONFIG", "Config.registry is not an http(s) url");
    }
    return url;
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
    return JSON.stringify({
        type: "settings",
        registry: addressWithoutCredentials(registryUrl(settings.registry)),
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
/** What the moving names of the lists were when they were asked, a file an answer (src/moving.ts). */
export const MOVING_DIR = "moving";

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

// How many links one path may go through — what the systems themselves allow before they say
// "too many levels of symbolic links". Links in a circle, or a link into itself, reach it.
const MAX_LINKS = 40;

const namesOf = (path: string): string[] => path.split(Path.sep === "\\" ? /[\\/]+/ : "/").filter(Boolean);

// Every path a path goes through on the way to where it really is. Walked name by name, as
// the system reads it: each name is looked at where the names before it really led, a link
// is replaced by the names it gives, and `..` goes up from where the walk really is — so a
// folder a link only passes through (`sub/../mine`) is on the way too. Each of them has to
// stay for the path to be read again. The walk ends at a name that is not there. More links
// than a path may have is an error: nothing is known about where such a path leads.
const waysTo = async (path: string): Promise<string[]> => {
    const ways = new Set([path]);
    let at = Path.parse(path).root;
    const rest = namesOf(path.slice(at.length));
    let links = 0;
    while (rest.length > 0) {
        // `.` and `..` are read by the join, from where the walk really is.
        const next = Path.join(at, rest.shift() as string);
        ways.add(next);
        const itself = await itselfAt(next);
        if (!itself) break;
        if (!itself.isSymbolicLink()) {
            at = next;
            continue;
        }
        links += 1;
        if (links > MAX_LINKS) {
            throw new FcmError("CACHE_FAILED", `Cannot follow ${path}: more than ${MAX_LINKS} links (a circle?)`);
        }
        let target: string;
        try {
            target = await afs.readlink(next);
        } catch (error) {
            throw new FcmError("CACHE_FAILED", `Cannot read ${next}`, { cause: error });
        }
        const targetRoot = Path.parse(target).root;
        if (targetRoot) at = targetRoot;
        rest.unshift(...namesOf(target.slice(targetRoot.length)));
    }
    return [...ways];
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
 * removed through it. A named path that goes through more links than a path may have is a
 * failure before anything is removed. Returns the absolute paths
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
    // The ways hold every folder above a named path: what holds something named is named.
    const named = (path: string): boolean =>
        names.has(path) || names.has(Path.join(realRoot, Path.relative(root, path)));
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
        // What an address served and what a tag pointed at: after a flush they are asked again.
        await afs.rm(Path.join(workingDir, MOVING_DIR), { recursive: true, force: true });
    } catch (error) {
        throw new FcmError("CACHE_FAILED", `Cannot remove the cache in ${workingDir}`, { cause: error });
    }
};
