// Resolve, read and search: which entry answers, by the rule of choice.

import * as afs from "node:fs/promises";
import type { ExtendedCache } from "../cache.js";
import { FcmError } from "../errors.js";
import { applyPatches } from "../patches.js";
import type { Choice, OrderOf, Packages } from "../pick.js";
import { pickEntry, settleChoice } from "../pick.js";
import { filterBySmartSearch } from "../search/index.js";
import type {
    IndexEntry,
    PackageId,
    Reference,
    ReportEntry,
    Resource,
    SearchParameter,
    SourceContext,
} from "../types/index.js";
import { installMissingOnce } from "./missing.js";
import { isAddressSpec, isPathSpec, parsePackageRef } from "./package-spec.js";
import { settled } from "./queue.js";
import type { ManagerState } from "./state.js";
import { ensureInitialized } from "./state.js";

export type LookupOptions = { package?: string; version?: string; sourceContext?: SourceContext };

// The index alone, with the filters of the question; nothing is installed here. One rule
// for every manager (pick.ts; README, "Which entry answers"): a version asked for, else
// the package of the reference, else everything it depends on, else everything loaded —
// and among those the most recent version of the resource.
// The index holds one version of a package. The package a reference is written in must
// be that very version (another version's manifest would choose for it); a dependency edge
// may be answered by the version the index holds.
export const packagesHeld = (state: ManagerState): Packages => ({
    dependenciesOf: (pkg) => {
        const info = state.cache.packages[pkg.name];
        if (!info || info.id.version !== pkg.version) return undefined;
        return (info.packageJson?.dependencies as Record<string, string> | undefined) ?? {};
    },
    versionsOf: (name) => {
        const info = state.cache.packages[name];
        return info ? [info.id.version] : [];
    },
});

// Where a package stands in the list its user wrote — what decides between two packages
// that hold the same version of a url. A package that is there only as a dependency comes
// after every package of the list.
const nameOfSpec = (state: ManagerState, spec: string): string | undefined => {
    const known = state.pathPackageMeta.get(spec)?.name;
    if (known || isPathSpec(spec) || isAddressSpec(spec)) return known;
    return parsePackageRef(spec).name;
};

const listedOrder = (state: ManagerState): OrderOf => {
    let names: (string | undefined)[] | undefined;
    return (pkg) => {
        if (!pkg) return Number.MAX_SAFE_INTEGER;
        names ??= [
            ...state.packageSpecs.map((spec) => nameOfSpec(state, spec)),
            ...Array.from(state.localPackages.values(), (e) => e.config.name),
        ];
        const at = names.indexOf(pkg.name);
        return at < 0 ? Number.MAX_SAFE_INTEGER : at;
    };
};

const choose = (state: ManagerState, canonicalUrl: string, options?: LookupOptions): Choice | undefined =>
    pickEntry(state.cache.entries[canonicalUrl] || [], options, packagesHeld(state), listedOrder(state));

export const lookupEntry = async (
    state: ManagerState,
    canonicalUrl: string,
    options?: LookupOptions,
): Promise<IndexEntry | undefined> => choose(state, canonicalUrl, options)?.entry;

const sayOnce = (state: ManagerState, report: ReportEntry[], entry: ReportEntry): void => {
    const said = state.choiceSaid.get(report) ?? new Set<string>();
    state.choiceSaid.set(report, said);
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
    state: ManagerState,
    canonicalUrl: string,
    options?: LookupOptions,
): Promise<{ entry: IndexEntry; record: ExtendedCache; report: ReportEntry[] }> => {
    for (;;) {
        await settled(state);
        ensureInitialized(state);

        // A url that nothing loaded answers is looked for in the catalog; one that is loaded,
        // even outside the context of the reference, is answered from what is loaded.
        let found = choose(state, canonicalUrl, options);
        if (!found && state.config.resolveMissing && (await installMissingOnce(state, canonicalUrl, options))) {
            found = choose(state, canonicalUrl, options);
        }
        if (!found) {
            if ((state.cache.entries[canonicalUrl] || []).length === 0) {
                throw new FcmError("NOT_FOUND", `Cannot resolve canonical URL: ${canonicalUrl}`);
            }
            throw new FcmError("NO_MATCH", `No matching resource found for ${canonicalUrl} with given options`);
        }
        // The index the choice was made over, and its report: settling may read files
        // (`several: "errorIfDifferent"` compares the candidates), and an index put meanwhile
        // is another one — its files may be gone, and what is said of this choice is not said
        // in its report. Only then the choice is made again, over the index in place.
        const record = state.cache;
        const report = state.reportEntries;
        let settledChoice: Awaited<ReturnType<typeof settleChoice>>;
        try {
            settledChoice = await settleChoice(canonicalUrl, options, found, state.choiceSettings, (entry) =>
                contentIn(state, record, entry, report),
            );
        } catch (error) {
            await settled(state);
            if (record === state.cache) throw error;
            continue;
        }
        for (const entry of settledChoice.said) sayOnce(state, report, entry);
        return { entry: settledChoice.entry, record, report };
    }
};

export const resolveEntry = async (
    state: ManagerState,
    canonicalUrl: string,
    options?: LookupOptions,
): Promise<IndexEntry> => entryCopy((await chosen(state, canonicalUrl, options)).entry);

export const resolve = async (
    state: ManagerState,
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
        const { entry, record, report } = await chosen(state, canonicalUrl, options);
        try {
            return await contentIn(state, record, entry, report);
        } catch (error) {
            await settled(state);
            if (record === state.cache) throw error;
        }
    }
};

// The resource of an entry as its package holds it, patches applied. Nothing of the index
// is written over it: its id is the id of the resource, and two packages that hold the
// same resource hold the same JSON.
// `said` is the report of that index: what a patch says of the resource is said there, not
// in the report of an index put while the file was read.
const contentIn = async (
    state: ManagerState,
    record: ExtendedCache,
    reference: Reference,
    said: ReportEntry[],
): Promise<Resource> => {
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
        patched = applyPatches(state.effectivePatches.fhirResource, pkg, parsed, (entry) => {
            said.push(entry);
        });
    } catch (err) {
        throw new FcmError("READ_FAILED", `Failed to read resource: ${err}`, { cause: err });
    }
    return patched ?? parsed;
};

export const read = async (state: ManagerState, reference: Reference): Promise<Resource> => {
    await settled(state);
    ensureInitialized(state);
    return contentIn(state, state.cache, reference, state.reportEntries);
};

type EntryFilter = { kind?: string; url?: string; type?: string; version?: string; package?: PackageId };

// The entries of the index themselves, for the manager's own use.
const entriesOf = (state: ManagerState, params: EntryFilter, record: ExtendedCache = state.cache): IndexEntry[] => {
    let results: IndexEntry[] = params.url ? (record.entries[params.url] ?? []) : Object.values(record.entries).flat();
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
    state: ManagerState,
    answer: (record: ExtendedCache, report: ReportEntry[]) => Promise<T>,
): Promise<T> => {
    for (;;) {
        await settled(state);
        ensureInitialized(state);
        const record = state.cache;
        try {
            return await answer(record, state.reportEntries);
        } catch (error) {
            // A change under way may be the reason (a flush removes the files before it
            // drops the index): wait for it, then see whether the index is still this one.
            await settled(state);
            if (record === state.cache) throw error;
        }
    }
};

export const searchEntries = async (state: ManagerState, params: EntryFilter): Promise<IndexEntry[]> => {
    await settled(state);
    ensureInitialized(state);
    return entriesOf(state, params).map(entryCopy);
};

export const search = async (
    state: ManagerState,
    params: {
        kind?: string;
        url?: string;
        type?: string;
        version?: string;
        package?: PackageId;
    },
): Promise<Resource[]> =>
    fromOneIndex(state, (record, report) =>
        Promise.all(entriesOf(state, params, record).map((entry) => contentIn(state, record, entry, report))),
    );

export const smartSearch = async (
    state: ManagerState,
    searchTerms: string[],
    filters?: {
        resourceType?: string;
        type?: string;
        kind?: string;
        package?: PackageId;
    },
): Promise<IndexEntry[]> => {
    await settled(state);
    ensureInitialized(state);

    // Start with base search using filters
    let results = await searchEntries(state, {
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

const searchParametersIn = (state: ManagerState, resourceType: string): Promise<SearchParameter[]> =>
    fromOneIndex(state, async (record, report) => {
        const found: SearchParameter[] = [];
        // By resourceType, not type: the `type` of a SearchParameter is the kind of the
        // parameter (token, string, …).
        for (const entry of entriesOf(state, {}, record)) {
            if (entry.resourceType !== "SearchParameter") continue;
            const resource = await contentIn(state, record, entry, report);
            const bases = resource.base || [];
            if (Array.isArray(bases) && bases.includes(resourceType)) {
                found.push(resource as unknown as SearchParameter);
            }
        }
        return found.sort((a, b) => (a.code || "").localeCompare(b.code || ""));
    });

export const getSearchParametersForResource = async (
    state: ManagerState,
    resourceType: string,
): Promise<SearchParameter[]> => {
    await settled(state);
    ensureInitialized(state);

    // Asked twice at once it is read once. The index dropped or built again while the list
    // is read forgets the key (forgetComputed): the list is the answer of the index it was
    // asked of, given to who asked, and not kept for the next one.
    const results = await state.searchParameters.getOrSet(state.kept.key(resourceType), () =>
        searchParametersIn(state, resourceType),
    );
    // What is kept is never handed out: a caller that changes its list changes no one else's.
    return structuredClone(results);
};
