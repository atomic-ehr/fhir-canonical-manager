/**
 * Index processing functionality
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ExtendedCache } from "../cache.js";
import { FcmError, isMissingFile } from "../errors.js";
import { byName, fileExists } from "../fs/index.js";
import type { IndexEntry, PackageJson, PatchReportSink } from "../types/index.js";
import { parseIndex } from "./parser.js";

/** A resource discovered from an index or directory scan, not yet committed to the cache. */
export type CollectedEntry = {
    filePath: string;
    resourceType: string;
    url: string;
    version?: string;
    kind?: string;
    type?: string;
    indexVersion: number;
};

/** Outcome of reading a `.index.json`. `count` may be 0 for a legitimately resource-free index. */
export type IndexLoadResult = { ok: true; count: number } | { ok: false; reason: "unparseable" | "missing-files" };

/**
 * Read and validate a package `.index.json`, collecting entries **without** mutating the
 * cache. On `"missing-files"` the partial (resolvable) set is still returned, so callers
 * can choose to commit it (`"use"`) or discard it and fall back to a scan (`"recover"`).
 *
 * No `.index.json` in the folder is `undefined` — there is no index to read. One that is
 * there and cannot be read is an error (`IO_FAILED`), not a broken index: what stands in it
 * is not known.
 */
export const collectFromIndex = async (
    basePath: string,
    report: PatchReportSink,
): Promise<{ result: IndexLoadResult; entries: CollectedEntry[] } | undefined> => {
    const indexPath = path.join(basePath, ".index.json");

    let indexContent: string;
    try {
        indexContent = await fs.readFile(indexPath, "utf-8");
    } catch (error) {
        if (isMissingFile(error)) return undefined;
        throw new FcmError("IO_FAILED", `Cannot read the index ${indexPath}`, { cause: error });
    }

    const index = parseIndex(indexContent, indexPath);
    if (!index) return { result: { ok: false, reason: "unparseable" }, entries: [] };

    const entries: CollectedEntry[] = [];
    let missingCount = 0;
    for (const file of index.files) {
        if (!file.url) continue;

        const filePath = path.join(basePath, file.filename);
        if (!(await fileExists(filePath))) {
            missingCount++;
            continue;
        }

        entries.push({
            filePath,
            resourceType: file.resourceType,
            url: file.url,
            // An index need not say the version (it is optional there): the resource does. Left
            // out, the version of the package would stand for it (pick.ts, versionOf) and the
            // resource would answer for a version it is not.
            version: file.version ?? (await versionIn(filePath, report)),
            kind: file.kind,
            type: file.type,
            indexVersion: index["index-version"],
        });
    }

    if (missingCount > 0) return { result: { ok: false, reason: "missing-files" }, entries };
    return { result: { ok: true, count: entries.length }, entries };
};

// The version a resource file says, when the index does not. A file that cannot be read is an
// error (IO_FAILED): what it says is not known, and an index built without it would be kept. A
// file that is not JSON says no version — the entry of the index stands, reading the resource
// fails (READ_FAILED), and the report says which file it was (`kind: "skipped"`).
const versionIn = async (filePath: string, report: PatchReportSink): Promise<string | undefined> => {
    let text: string;
    try {
        text = await fs.readFile(filePath, "utf-8");
    } catch (error) {
        throw new FcmError("IO_FAILED", `Cannot read ${filePath}`, { cause: error });
    }
    try {
        const version = (JSON.parse(text) as { version?: unknown } | null)?.version;
        return typeof version === "string" ? version : undefined;
    } catch (error) {
        report({
            kind: "skipped",
            file: filePath,
            reason: `not JSON, its version is not known: ${error instanceof Error ? error.message : String(error)}`,
        });
        return undefined;
    }
};

/**
 * Read FHIR resources directly from a directory (no `.index.json`), collecting entries
 * **without** mutating the cache. A JSON file without `resourceType` / `url` is not a
 * resource; a file that cannot be read or parsed is skipped and said so in `report`
 * (`kind: "skipped"`). A folder that is not there holds nothing; one that cannot be read is
 * an error.
 */
export const collectFromDirectory = async (dirPath: string, report: PatchReportSink): Promise<CollectedEntry[]> => {
    const entries: CollectedEntry[] = [];

    let dirents: import("node:fs").Dirent[];
    try {
        dirents = await fs.readdir(dirPath, { withFileTypes: true });
    } catch (error) {
        if (isMissingFile(error)) return entries;
        throw new FcmError("IO_FAILED", `Cannot read the folder ${dirPath}`, { cause: error });
    }
    // By name, not as the disk lists them: two files of one url stand in the same order on
    // every machine.
    dirents.sort(byName);
    for (const dirent of dirents) {
        if (!dirent.isFile() || !dirent.name.endsWith(".json")) continue;
        if (dirent.name === "package.json" || dirent.name === ".index.json") continue;

        const filePath = path.join(dirPath, dirent.name);
        try {
            const resource = JSON.parse(await fs.readFile(filePath, "utf-8"));
            if (!resource.resourceType || !resource.url) continue;
            entries.push({
                filePath,
                resourceType: resource.resourceType,
                url: resource.url,
                version: resource.version,
                kind: resource.kind,
                type: resource.type,
                indexVersion: 0,
            });
        } catch (error) {
            report({ kind: "skipped", file: filePath, reason: error instanceof Error ? error.message : String(error) });
        }
    }

    return entries;
};

/**
 * Commit collected entries into the cache (reference manager + entry index). Returns the
 * committed count — what was indexed, not what a manager resolves: the index is raw, and
 * `indexEntry` patches run per manager in `applyIndexEntryPatches`.
 */
export const commitEntries = (cache: ExtendedCache, packageJson: PackageJson, entries: CollectedEntry[]): number => {
    const pkg = { name: packageJson.name, version: packageJson.version };
    let committed = 0;
    for (const entry of entries) {
        const id = cache.referenceManager.generateId({
            packageName: packageJson.name,
            packageVersion: packageJson.version,
            filePath: entry.filePath,
        });

        const indexEntry: IndexEntry = {
            id,
            resourceType: entry.resourceType,
            indexVersion: entry.indexVersion,
            url: entry.url,
            version: entry.version,
            kind: entry.kind,
            type: entry.type,
            package: pkg,
        };

        // A url-less entry can't be resolved by canonical URL, so skip the whole commit
        // rather than register/count an entry absent from the url index.
        const url = indexEntry.url;
        if (!url) continue;

        cache.referenceManager.set(id, {
            packageName: packageJson.name,
            packageVersion: packageJson.version,
            filePath: entry.filePath,
            resourceType: indexEntry.resourceType,
            url,
            version: indexEntry.version,
        });

        if (!cache.entries[url]) cache.entries[url] = [];
        cache.entries[url]?.push(indexEntry);
        committed++;
    }
    return committed;
};

/**
 * Committing wrapper over `collectFromIndex` — reads the index and commits its entries,
 * warning on partial corruption (files referenced but missing on disk).
 */
export const processIndex = async (
    basePath: string,
    packageJson: PackageJson,
    cache: ExtendedCache,
    report: PatchReportSink,
): Promise<void> => {
    const indexed = await collectFromIndex(basePath, report);
    if (!indexed) return;
    const { result, entries } = indexed;
    commitEntries(cache, packageJson, entries);
    if (!result.ok && result.reason === "missing-files") {
        console.warn(
            `Warning: ${packageJson.name}@${packageJson.version} .index.json references file(s) not found on disk — index may be corrupt`,
        );
    }
};
