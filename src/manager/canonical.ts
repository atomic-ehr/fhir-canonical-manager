/**
 * Main CanonicalManager implementation
 *
 * The code is in the files beside this one:
 *   options.ts           the options of a manager that are checked when it is made
 *   state.ts             the state of one manager: what it was given, what it holds, what changes
 *   queue.ts             one change at a time: a reader waits for the change that is going on
 *   archives.ts          an archive of a package: read, checked, kept under its hash
 *   local-packages.ts    local folders as packages: kept copies, the part of the cache key, installing
 *   sources.ts           what the installer is given: archives, addresses and tags that are asked once
 *   build.ts             the cache key and the build: an index made aside and put in place whole
 *   lifecycle.ts         init and destroy, and a change that is put back whole when it fails
 *   answers.ts           resolve, read and search: which entry answers, by the rule of choice
 *   missing.ts           resolveMissing: a package of the catalog installed for a url that is not there
 *   packages.ts          packages added later, the cache flushed, the working directory pruned
 */

import { chainManagers } from "../chain.js";
import { createMemoryManager, MEMORY_PACKAGE, memoryResourceList } from "../memory.js";
import type { CanonicalManager, Config, ReportEntry } from "../types/index.js";
import {
    getSearchParametersForResource,
    read,
    resolve,
    resolveEntry,
    search,
    searchEntries,
    smartSearch,
} from "./answers.js";
import { destroy, getPackages, init } from "./lifecycle.js";
import { addLocalPackage, addPackages, addTgzPackage, flushCache, packageJson, prune } from "./packages.js";
import { createManagerState } from "./state.js";

export { DEFAULT_PACKAGE_INDEX } from "./options.js";

export const createCanonicalManager = (config: Config): CanonicalManager => {
    const state = createManagerState(config);

    const manager: CanonicalManager = {
        init: () => init(state),
        destroy: () => destroy(state),
        packages: () => getPackages(state),
        addPackages: (...newPackages) => addPackages(state, ...newPackages),
        addTgzPackage: (config) => addTgzPackage(state, config),
        addLocalPackage: (config) => addLocalPackage(state, config),
        flushCache: () => flushCache(state),
        prune: () => prune(state),
        revision: () => state.revision,
        resolveEntry: (canonicalUrl, options) => resolveEntry(state, canonicalUrl, options),
        resolve: (canonicalUrl, options) => resolve(state, canonicalUrl, options),
        read: (reference) => read(state, reference),
        searchEntries: (params) => searchEntries(state, params),
        search: (params) => search(state, params),
        smartSearch: (searchTerms, filters) => smartSearch(state, searchTerms, filters),
        getSearchParametersForResource: (resourceType) => getSearchParametersForResource(state, resourceType),
        packageJson: (packageName) => packageJson(state, packageName),
        report: (): ReportEntry[] => [...state.reportEntries, ...state.fetchedEntries],
    };
    // The chain asked in order: resources in memory, your own resolvers, the installed
    // packages (src/chain.ts). Without either, the manager itself.
    // The resources are a manager with the settings of this one: a choice among them is judged
    // as a choice among the packages is.
    const inMemory = state.config.resources
        ? [
              createMemoryManager({
                  packages: [{ ...MEMORY_PACKAGE, resources: memoryResourceList(state.config.resources) }],
                  ...(state.config.choice ? { choice: state.config.choice } : {}),
              }),
          ]
        : [];
    const chain = [...inMemory, ...(state.config.resolvers ?? [])];
    return chain.length > 0 ? chainManagers(...chain, manager) : manager;
};
