/**
 * npm package loading into cache
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ExtendedCache } from "../cache.js";
import { loadPackage, type ScanOptions } from "./package.js";

export const loadPackagesIntoCache = async (cache: ExtendedCache, pwd: string, options: ScanOptions): Promise<void> => {
    const nodeModulesPath = path.join(pwd, "node_modules");
    // By name, not as the disk lists them: the order of the index is the same on every machine.
    const byName = (a: { name: string }, b: { name: string }) => {
        if (a.name < b.name) return -1;
        return a.name > b.name ? 1 : 0;
    };
    const entries = (await fs.readdir(nodeModulesPath, { withFileTypes: true })).sort(byName);
    const warnings: string[] = [];

    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const packagePath = path.join(entry.parentPath, entry.name);

        if (entry.name.startsWith("@")) {
            const scopedEntries = (await fs.readdir(packagePath, { withFileTypes: true })).sort(byName);
            for (const scopedEntry of scopedEntries) {
                if (!scopedEntry.isDirectory()) continue;
                const w = await loadPackage(path.join(packagePath, scopedEntry.name), cache, options);
                if (w) warnings.push(w);
            }
        } else {
            const w = await loadPackage(packagePath, cache, options);
            if (w) warnings.push(w);
        }
    }

    if (warnings.length > 0) {
        console.warn(`Warnings:\n${warnings.map((w) => `  - ${w}`).join("\n")}`);
    }
};
