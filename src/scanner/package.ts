/**
 * Package scanning functionality
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ExtendedCache } from "../cache.js";
import { FcmError } from "../errors.js";
import { fileExists } from "../fs/index.js";
import { applyPatches } from "../patches.js";
import type { PackageIndexMode, PackageJson, Patches, PatchReportSink } from "../types/index.js";
import { collectFromDirectory, collectFromIndex, commitEntries } from "./processor.js";

const CORE_PACKAGE_PATTERN = /^hl7\.fhir\.r\d+\.core$/;

const isCorePackage = (name: string): boolean => CORE_PACKAGE_PATTERN.test(name);

const hasCorePackageDependency = (dependencies: Record<string, string> | undefined): boolean => {
    if (!dependencies) return false;
    return Object.keys(dependencies).some(isCorePackage);
};

/** Options for scanning a package into the cache. The mode and composed patches are resolved by the caller. */
export type ScanOptions = {
    packageIndexMode: PackageIndexMode;
    /** Composed patches (transforms + exclusions), applied at the package, entry, and resource phases. */
    patches: Patches;
    /** Diagnostics sink for patch/recovery/exclusion reasons. */
    report: PatchReportSink;
};

/**
 * Load a package's resources into the cache: use the shipped index, scan the directory,
 * or recover (scan when the index is corrupt). Returns the committed count and whether
 * the shipped index was used (drives the "no .index.json" diagnostic).
 */
const loadResources = async (
    packagePath: string,
    packageJson: PackageJson,
    cache: ExtendedCache,
    mode: PackageIndexMode,
    report: PatchReportSink,
): Promise<{ count: number; usedIndex: boolean }> => {
    const pkgId = `${packageJson.name}@${packageJson.version}`;

    // One folder read by the index it ships. A corrupt index: "recover" scans the folder and
    // says so in the report; "use" keeps the part that is there and warns. The same for the
    // package folder and for its examples — an index is not trusted more for where it lies.
    const byIndex = async (
        folder: string,
        name: string,
        indexed: NonNullable<Awaited<ReturnType<typeof collectFromIndex>>>,
    ): Promise<{ count: number; usedIndex: boolean; ok: boolean }> => {
        const { result, entries } = indexed;
        if (result.ok) return { count: commitEntries(cache, packageJson, entries), usedIndex: true, ok: true };
        if (mode === "recover") {
            console.warn(`Recovered ${pkgId}: ${name} is ${result.reason}; scanning directory instead.`);
            const count = commitEntries(cache, packageJson, await collectFromDirectory(folder, report));
            report({
                kind: "index-recovery",
                package: { name: packageJson.name, version: packageJson.version },
                reason: result.reason,
                recovered: count,
            });
            return { count, usedIndex: false, ok: false };
        }
        const count = commitEntries(cache, packageJson, entries);
        console.warn(
            `Warning: ${pkgId} ${name} is ${result.reason}; loaded ${count} resource(s). ` +
                `Set packageIndex: "recover" to fall back to a directory scan.`,
        );
        return { count, usedIndex: true, ok: false };
    };

    // No shipped index, or one that is not to be used → scan the directory.
    const indexed = mode === "regenerate" ? undefined : await collectFromIndex(packagePath, report);
    if (!indexed) {
        const count = commitEntries(cache, packageJson, await collectFromDirectory(packagePath, report));
        if (count > 0) {
            console.warn(`Warning: index generated for ${packageJson.name} (${count} resources)`);
        }
        return { count, usedIndex: false };
    }

    const root = await byIndex(packagePath, ".index.json", indexed);
    if (!root.ok) return { count: root.count, usedIndex: root.usedIndex };

    // Usable shipped index (plus any examples index).
    const examplesPath = path.join(packagePath, "examples");
    const examples = await collectFromIndex(examplesPath, report);
    if (!examples) return { count: root.count, usedIndex: true };
    return {
        count: root.count + (await byIndex(examplesPath, "examples/.index.json", examples)).count,
        usedIndex: true,
    };
};

/**
 * Load a package into cache. Always registers. Scans resources if possible.
 * Returns a warning string if there's something to warn about, undefined otherwise.
 */
export const loadPackage = async (
    packagePath: string,
    cache: ExtendedCache,
    options: ScanOptions,
): Promise<string | undefined> => {
    const { packageIndexMode: mode, patches, report } = options;

    const packageJsonPath = path.join(packagePath, "package.json");
    if (!(await fileExists(packageJsonPath))) return undefined;

    let packageJson: PackageJson;
    try {
        const content = await fs.readFile(packageJsonPath, "utf-8");
        let parsed = JSON.parse(content);
        const result = applyPatches(
            patches.packageJson,
            { name: parsed.name, version: parsed.version },
            parsed,
            report,
        );
        if (result) parsed = result;
        packageJson = parsed as PackageJson;
    } catch (error) {
        // The package is there but cannot be read: a broken package.json, a disk error or a
        // failed patch is not "no package".
        throw new FcmError("PACKAGE_INVALID", `Cannot read the package at ${packagePath}`, { cause: error });
    }

    // Always register
    cache.packages[packageJson.name] = {
        id: { name: packageJson.name, version: packageJson.version },
        path: packagePath,
        canonical: packageJson.canonical,
        fhirVersions: packageJson.fhirVersions,
        packageJson,
    };

    const { count, usedIndex } = await loadResources(packagePath, packageJson, cache, mode, report);

    // No resources = not a FHIR package, no warning needed
    if (count === 0) return undefined;

    // Collect issues
    const hasFhirVersions = Array.isArray(packageJson.fhirVersions) && packageJson.fhirVersions.length > 0;
    const hasCoreDep = isCorePackage(packageJson.name) || hasCorePackageDependency(packageJson.dependencies);
    const issues: string[] = [];
    if (!usedIndex) issues.push("no .index.json");
    if (!hasFhirVersions) issues.push("no fhirVersions");
    if (!hasCoreDep) issues.push("no core dependency");

    if (issues.length === 0) return undefined;
    return `${packageJson.name}: ${issues.join(", ")}`;
};
