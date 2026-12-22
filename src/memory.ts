/**
 * A canonical manager over resources held in memory — for tests, and for a caller who has
 * the resources already. It answers like `createCanonicalManager` (the same choice of an
 * entry for a url, the same errors with the same codes) and touches neither the disk nor
 * the network. Packages are given whole; adding packages later is not supported.
 */

import { chainManagers } from "./chain.js";
import { FcmError } from "./errors.js";
import { type Choice, checkedChoice, pickEntry, settleChoice } from "./pick.js";
import { filterBySmartSearch } from "./search/index.js";
import type {
    CanonicalManager,
    ChoiceConfig,
    IndexEntry,
    PackageId,
    PackageJson,
    PackageName,
    Reference,
    ReportEntry,
    Resource,
    SearchParameter,
    SourceContext,
} from "./types/index.js";

/** One package of a memory manager: its id, its dependencies and its resources as written. */
export interface MemoryPackage {
    name: PackageName;
    version: string;
    dependencies?: Record<string, string>;
    /** FHIR resources; each needs `resourceType`, and `url` to be found by canonical url. */
    resources: Record<string, unknown>[];
}

export interface MemoryManagerConfig {
    packages: MemoryPackage[];
    /** A url outside its context, or with more than one answer: answer or fail (`ChoiceConfig`). */
    choice?: ChoiceConfig;
}

/**
 * Resources without a package of their own: a list, or a Map keyed by canonical url (a
 * resource without `url` takes its key; a different `url` is an error). They are held as one
 * package, `MEMORY_PACKAGE`.
 */
export type MemoryResources = Record<string, unknown>[] | Map<string, Record<string, unknown>>;

/** The package that holds resources given without one. Not a valid npm name: it names no real package. */
export const MEMORY_PACKAGE: PackageId = { name: "#memory", version: "0" };

/** The resources of a list or a Map, each with its url. */
export function memoryResourceList(resources: MemoryResources): Record<string, unknown>[] {
    if (Array.isArray(resources)) return resources;
    return [...resources].map(([key, resource]) => {
        if (resource.url === undefined) return { ...resource, url: key };
        if (resource.url !== key) {
            throw new FcmError("INVALID_CONFIG", `Resource under ${key} has url ${String(resource.url)}`);
        }
        return resource;
    });
}

type LookupOptions = { package?: string; version?: string; sourceContext?: SourceContext };

type Held = { entry: IndexEntry; resource: Resource };

// Each memory manager names its entries in a space of its own: two managers (or a manager and
// a layer of resources over another one) never share a reference id.
let managers = 0;

export function createMemoryManager(input: MemoryManagerConfig | MemoryResources): CanonicalManager {
    const space = `memory-${++managers}`;
    const config: MemoryManagerConfig =
        Array.isArray(input) || input instanceof Map
            ? { packages: [{ ...MEMORY_PACKAGE, resources: memoryResourceList(input) }] }
            : input;
    // A misspelt mode is an error when the manager is made, not the default.
    const choiceSettings = checkedChoice(config.choice);
    const byUrl = new Map<string, IndexEntry[]>();
    const byId = new Map<string, Held>();
    // The id each resource was given with (or none): `read` answers the reference id instead.
    const givenIds = new Map<string, unknown>();
    const all: IndexEntry[] = [];
    let seq = 0;
    const packageJsons = new Map<PackageName, PackageJson>();
    // Every version given, by name#version: the manifest of the package a reference is written
    // in must be of that version, never of another one loaded under the same name.
    const manifests = new Map<string, PackageJson>();
    const ids: PackageId[] = [];

    for (const pkg of config.packages) {
        const id: PackageId = { name: pkg.name, version: pkg.version };
        ids.push(id);
        const manifest: PackageJson = {
            name: pkg.name,
            version: pkg.version,
            ...(pkg.dependencies ? { dependencies: { ...pkg.dependencies } } : {}),
        };
        packageJsons.set(pkg.name, manifest);
        manifests.set(`${pkg.name}#${pkg.version}`, manifest);
        pkg.resources.forEach((raw, i) => {
            const resourceType = typeof raw.resourceType === "string" ? raw.resourceType : undefined;
            if (!resourceType) {
                throw new FcmError(
                    "INVALID_CONFIG",
                    `Resource ${i} of package ${pkg.name}#${pkg.version} has no resourceType`,
                );
            }
            // A reference id of its own for every entry — never the id of the resource, which two
            // resources of one package may share (or one may lack and another spell as its index).
            const refId = `${space}/${pkg.name}#${pkg.version}/${resourceType}/${seq++}`;
            const str = (key: string) => (typeof raw[key] === "string" ? (raw[key] as string) : undefined);
            const entry: IndexEntry = {
                id: refId,
                resourceType,
                indexVersion: 0,
                ...(str("kind") ? { kind: str("kind") } : {}),
                ...(str("url") ? { url: str("url") } : {}),
                ...(str("type") ? { type: str("type") } : {}),
                ...(str("version") ? { version: str("version") } : {}),
                package: id,
            };
            // A copy of its own: who changes the resource it gave changes nothing here — the
            // revision of a memory manager never moves, so its answers must not either.
            byId.set(refId, { entry, resource: { ...structuredClone(raw), id: refId, resourceType } as Resource });
            givenIds.set(refId, raw.id);
            all.push(entry);
            if (entry.url) {
                const list = byUrl.get(entry.url) ?? [];
                list.push(entry);
                byUrl.set(entry.url, list);
            }
        });
    }

    // One rule for every manager (pick.ts; README, "Which entry answers"): a version asked
    // for, else the package of the reference, else everything it depends on, else everything
    // held — and among those the most recent version of the resource. Two packages that hold
    // the same version: the one given first — the entries of a url are held in the order the
    // packages were given, so no other order is asked for.
    const choose = (url: string, options?: LookupOptions): Choice | undefined =>
        pickEntry(byUrl.get(url) ?? [], options, {
            // Each version by its own manifest; an edge to a version that is not held leads to
            // every version of that package that is (pick.ts, dependencyClosure).
            dependenciesOf: (pkg) => {
                const manifest = manifests.get(`${pkg.name}#${pkg.version}`);
                return manifest ? ((manifest.dependencies as Record<string, string> | undefined) ?? {}) : undefined;
            },
            versionsOf: (name) => ids.filter((id) => id.name === name).map((id) => id.version),
        });
    // What there is to say about a choice (report()), each thing once.
    const said = new Map<string, ReportEntry>();

    // What is answered is a copy: the index is never changed by who asked.
    const entryCopy = (entry: IndexEntry): IndexEntry => ({
        ...entry,
        ...(entry.package ? { package: { ...entry.package } } : {}),
    });

    const resolveEntry = async (url: string, options?: LookupOptions): Promise<IndexEntry> => {
        const found = choose(url, options);
        if (found) {
            // The resource as it was given, without the reference id `read` puts in.
            const settled = await settleChoice(url, options, found, choiceSettings, async (entry) => {
                const { id: _id, ...content } = byId.get(entry.id)?.resource ?? { id: "" };
                return { ...content, id: givenIds.get(entry.id) };
            });
            for (const entry of settled.said) said.set(JSON.stringify(entry), entry);
            return entryCopy(settled.entry);
        }
        if ((byUrl.get(url) ?? []).length === 0) {
            throw new FcmError("NOT_FOUND", `Cannot resolve canonical URL: ${url}`);
        }
        throw new FcmError("NO_MATCH", `No matching resource found for ${url} with given options`);
    };

    const read = async (reference: Reference): Promise<Resource> => {
        const held = byId.get(reference.id);
        if (!held) throw new FcmError("INVALID_REFERENCE", `Invalid reference ID: ${reference.id}`);
        // A copy: a caller that changes what it read does not change the manager.
        return structuredClone(held.resource);
    };

    const searchEntries = async (params: {
        kind?: string;
        url?: string;
        type?: string;
        version?: string;
        package?: PackageId;
    }): Promise<IndexEntry[]> => {
        let results = params.url ? [...(byUrl.get(params.url) ?? [])] : [...all];
        if (params.kind !== undefined) results = results.filter((e) => e.kind === params.kind);
        if (params.type !== undefined) results = results.filter((e) => e.type === params.type);
        if (params.version !== undefined) results = results.filter((e) => e.version === params.version);
        if (params.package) {
            const pkg = params.package;
            results = results.filter((e) => e.package?.name === pkg.name && e.package?.version === pkg.version);
        }
        return results.map(entryCopy);
    };

    const notSupported = (what: string) => async (): Promise<never> => {
        throw new FcmError("NOT_SUPPORTED", `${what} is not supported by a memory manager`);
    };

    const packageMap = (): Record<string, PackageId> =>
        Object.fromEntries(ids.map((id) => [`${id.name}@${id.version}`, { ...id }]));

    return {
        init: async () => packageMap(),
        destroy: async () => {},
        packages: async () => ids.map((id) => ({ ...id })),
        addPackages: notSupported("addPackages"),
        addTgzPackage: notSupported("addTgzPackage"),
        addLocalPackage: notSupported("addLocalPackage"),
        flushCache: async () => {},
        // What is held in memory is given once and never changes.
        revision: () => 0,
        resolveEntry,
        resolve: async (url, options) => read(await resolveEntry(url, options)),
        read,
        searchEntries,
        search: async (params) => Promise.all((await searchEntries(params)).map((e) => read(e))),
        smartSearch: async (terms, filters) => {
            let results = await searchEntries({ kind: filters?.kind, package: filters?.package });
            if (filters?.resourceType) results = results.filter((e) => e.resourceType === filters.resourceType);
            if (filters?.type) results = results.filter((e) => e.type === filters.type);
            return filterBySmartSearch(results, terms);
        },
        getSearchParametersForResource: async (resourceType: string): Promise<SearchParameter[]> => {
            const out: SearchParameter[] = [];
            for (const e of all) {
                if (e.resourceType !== "SearchParameter") continue;
                const resource = (await read(e)) as unknown as SearchParameter;
                if (Array.isArray(resource.base) && resource.base.includes(resourceType)) out.push(resource);
            }
            return out.sort((a, b) => (a.code || "").localeCompare(b.code || ""));
        },
        packageJson: async (name: PackageName): Promise<PackageJson> => {
            const pkg = packageJsons.get(name);
            if (!pkg) throw new FcmError("PACKAGE_NOT_FOUND", `Package ${name} not found`);
            return structuredClone(pkg);
        },
        report: () => structuredClone([...said.values()]),
    };
}

/**
 * A manager whose own resources (held in memory, as one package `MEMORY_PACKAGE`) are looked
 * in first, then `next`: a chain of the two (`chainManagers`). A question that names another
 * package, or a version they do not have, is a miss in memory and goes on to `next`; an error
 * of `next` is its own.
 */
export function withMemoryResources(next: CanonicalManager, resources: MemoryResources): CanonicalManager {
    return chainManagers(createMemoryManager(resources), next);
}
