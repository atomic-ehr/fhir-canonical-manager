// One rule for choosing among the entries of one url, for every manager (FHIR-106).
//
// A version asked for is that version or nothing. Without one, the package the reference is
// written in (`sourceContext`) answers first, then its dependencies — breadth first, in the
// order its package.json names them, transitively — and only then the first entry in the
// order the packages were given. A package's own choice of a dependency wins over load order.
import type { IndexEntry, PackageId } from "./types/index.js";

export type PickOptions = {
    package?: string;
    version?: string;
    sourceContext?: { package?: PackageId };
};

/** The dependencies a package declares (`name → version`), if the manager knows them. */
export type DependenciesOf = (pkg: PackageId) => Record<string, string> | undefined;

export function pickEntry(
    entries: readonly IndexEntry[],
    options: PickOptions | undefined,
    dependenciesOf: DependenciesOf,
): IndexEntry | undefined {
    let pool = [...entries];
    if (options?.package) pool = pool.filter((e) => e.package?.name === options.package);
    if (options?.version) pool = pool.filter((e) => e.version === options.version);
    if (pool.length === 0) return undefined;
    const context = options?.sourceContext?.package;
    if (!context) return pool[0];
    const exact = (pkg: PackageId) =>
        pool.find((e) => e.package?.name === pkg.name && e.package?.version === pkg.version);
    // A dependency names a version (or a range): that version if it is loaded, else the one
    // version of that package the manager holds.
    const byName = (pkg: PackageId) => exact(pkg) ?? pool.find((e) => e.package?.name === pkg.name);
    const own = exact(context);
    if (own) return own;
    const seen = new Set<string>([context.name]);
    let level: PackageId[] = [context];
    while (level.length > 0) {
        const next: PackageId[] = [];
        for (const pkg of level) {
            for (const [name, version] of Object.entries(dependenciesOf(pkg) ?? {})) {
                if (seen.has(name)) continue;
                seen.add(name);
                const dep = { name, version };
                const found = byName(dep);
                if (found) return found;
                next.push(dep);
            }
        }
        level = next;
    }
    return pool[0];
}
