/**
 * A canonical manager over resources held in memory — for tests, and for a caller who has
 * the resources already. It answers like `createCanonicalManager` (the same choice of an
 * entry for a url, the same errors with the same codes) and touches neither the disk nor
 * the network. Packages are given whole; adding packages later is not supported.
 */

import { FcmError } from "./errors.js";
import { filterBySmartSearch } from "./search/index.js";
import type {
    CanonicalManager,
    IndexEntry,
    PackageId,
    PackageJson,
    PackageName,
    Reference,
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
    const byUrl = new Map<string, IndexEntry[]>();
    const byId = new Map<string, Held>();
    const all: IndexEntry[] = [];
    let seq = 0;
    const packageJsons = new Map<PackageName, PackageJson>();
    const ids: PackageId[] = [];

    for (const pkg of config.packages) {
        const id: PackageId = { name: pkg.name, version: pkg.version };
        ids.push(id);
        packageJsons.set(pkg.name, {
            name: pkg.name,
            version: pkg.version,
            ...(pkg.dependencies ? { dependencies: { ...pkg.dependencies } } : {}),
        });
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
            byId.set(refId, { entry, resource: { ...raw, id: refId, resourceType } as Resource });
            all.push(entry);
            if (entry.url) {
                const list = byUrl.get(entry.url) ?? [];
                list.push(entry);
                byUrl.set(entry.url, list);
            }
        });
    }

    // As the disk manager chooses: `package` and `version` filter; `sourceContext` only puts
    // an entry of the context package itself first; otherwise the first entry that passes.
    const pickEntry = (url: string, options?: LookupOptions): IndexEntry | undefined => {
        let filtered = [...(byUrl.get(url) ?? [])];
        if (options?.package) filtered = filtered.filter((e) => e.package?.name === options.package);
        if (options?.version) filtered = filtered.filter((e) => e.version === options.version);
        const context = options?.sourceContext?.package;
        const own = context
            ? filtered.find((e) => e.package?.name === context.name && e.package?.version === context.version)
            : undefined;
        return own ?? filtered[0];
    };

    const resolveEntry = async (url: string, options?: LookupOptions): Promise<IndexEntry> => {
        const found = pickEntry(url, options);
        if (found) return found;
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
        return results;
    };

    const notSupported = (what: string) => async (): Promise<never> => {
        throw new FcmError("NOT_SUPPORTED", `${what} is not supported by a memory manager`);
    };

    const packageMap = (): Record<string, PackageId> =>
        Object.fromEntries(ids.map((id) => [`${id.name}@${id.version}`, id]));

    return {
        init: async () => packageMap(),
        destroy: async () => {},
        packages: async () => ids.map((id) => ({ ...id })),
        addPackages: notSupported("addPackages"),
        addTgzPackage: notSupported("addTgzPackage"),
        addLocalPackage: notSupported("addLocalPackage"),
        flushCache: async () => {},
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
        report: () => [],
    };
}

/**
 * A manager whose own resources (held in memory, as one package `MEMORY_PACKAGE`) are looked
 * in first, then `next`. A question that names another package, or a version they do not
 * have, is a miss in memory and goes on to `next`; an error of `next` is its own.
 */
export function withMemoryResources(next: CanonicalManager, resources: MemoryResources): CanonicalManager {
    const memory = createMemoryManager(resources);
    // The reference ids of the resources in memory: a read is routed by them, never by a prefix
    // another manager could share.
    const own = new Set<string>();
    const ready = memory.searchEntries({}).then((entries) => {
        for (const e of entries) own.add(e.id);
    });
    // As the manager it wraps: nothing is answered before init().
    let initialized = false;
    const ensureInitialized = async () => {
        if (!initialized) throw new FcmError("NOT_INITIALIZED", "CanonicalManager not initialized. Call init() first.");
        await ready;
    };
    const resolveEntry: CanonicalManager["resolveEntry"] = async (url, options) => {
        await ensureInitialized();
        try {
            return await memory.resolveEntry(url, options);
        } catch {
            // The memory manager throws only NOT_FOUND / NO_MATCH: a miss here.
            return next.resolveEntry(url, options);
        }
    };
    const read: CanonicalManager["read"] = async (reference) => {
        await ensureInitialized();
        return own.has(reference.id) ? memory.read(reference) : next.read(reference);
    };
    const searchEntries: CanonicalManager["searchEntries"] = async (params) => [
        ...(await ensureInitialized().then(() => memory.searchEntries(params))),
        ...(await next.searchEntries(params)),
    ];
    return {
        ...next,
        init: async () => {
            const packages = { ...(await memory.init()), ...(await next.init()) };
            initialized = true;
            return packages;
        },
        packages: async () => {
            await ensureInitialized();
            return [...(await memory.packages()), ...(await next.packages())];
        },
        resolveEntry,
        resolve: async (url, options) => read(await resolveEntry(url, options)),
        read,
        searchEntries,
        search: async (params) => Promise.all((await searchEntries(params)).map((e) => read(e))),
        smartSearch: async (terms, filters) => [
            ...(await ensureInitialized().then(() => memory.smartSearch(terms, filters))),
            ...(await next.smartSearch(terms, filters)),
        ],
        getSearchParametersForResource: async (resourceType) =>
            [
                ...(await ensureInitialized().then(() => memory.getSearchParametersForResource(resourceType))),
                ...(await next.getSearchParametersForResource(resourceType)),
            ].sort((a, b) => (a.code || "").localeCompare(b.code || "")),
        packageJson: async (name) => {
            await ensureInitialized();
            return name === MEMORY_PACKAGE.name ? memory.packageJson(name) : next.packageJson(name);
        },
        // Torn down with the manager it wraps: nothing is answered again before init().
        destroy: async () => {
            initialized = false;
            await next.destroy();
        },
        flushCache: async () => {
            initialized = false;
            await next.flushCache();
        },
    };
}
