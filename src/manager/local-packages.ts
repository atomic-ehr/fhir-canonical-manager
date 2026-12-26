// Local folders as packages: kept copies, the part of the cache key, installing.

import { createHash, randomUUID } from "node:crypto";
import * as afs from "node:fs/promises";
import * as Path from "node:path";
import { LOCALS_DIR } from "../cache.js";
import { FcmError, isMissingFile } from "../errors.js";
import { ensureDir, fileExists } from "../fs/index.js";
import { installLocalFolder } from "../local.js";
import { installPackages } from "../package.js";
import type { LocalPackageConfig, PackageName, PatchReportSink } from "../types/index.js";
import { sourceOf } from "./sources.js";
import type { ManagerState } from "./state.js";

export interface LocalPackageEntry {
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

const localPackageTargetPath = (packageName: PackageName, npmPackagePath: string): string => {
    const segments = packageName.startsWith("@") ? packageName.split("/") : [packageName];
    return Path.join(npmPackagePath, "node_modules", ...segments);
};

export const ensureLocalPackagesPresent = async (state: ManagerState, npmPackagePath: string): Promise<boolean> => {
    if (state.localPackages.size === 0) return true;
    for (const entry of state.localPackages.values()) {
        const targetPath = localPackageTargetPath(entry.config.name, npmPackagePath);
        if (!(await fileExists(targetPath))) {
            return false;
        }
    }
    return true;
};

export const installConfiguredLocalPackages = async (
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
export const readLocalPackages = async (state: ManagerState): Promise<void> => {
    for (const entry of state.localPackages.values()) {
        const { hash, kept } = await keepLocal(state.workingDir, entry.config.path);
        entry.read = { kept, cacheKeyPart: localCacheKeyPart(entry.config, hash) };
    }
};
