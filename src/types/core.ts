/**
 * Core public API types for FHIR Canonical Manager
 */

import type { Cache } from "@atomic-ehr/core";

/**
 * What `read` is given: the id of an entry of the index. The id is the manager's own name for
 * one resource of one package — never the `id` of the FHIR resource, which two resources may
 * share and one may lack.
 */
export interface Reference {
    id: string;
    resourceType: string;
}

export type PackageName = string;
export type PackageVersion = string;

export type PackageId = {
    name: PackageName;
    version: PackageVersion;
};

export interface IndexEntry extends Reference {
    indexVersion: number;
    kind?: string;
    url?: string;
    type?: string;
    version?: string;
    package?: PackageId;
}

/**
 * A FHIR resource as its package holds it (patches applied). Its `id` is the id of the
 * resource — what the file says, or nothing; the id of the index entry it was read by is on
 * the entry, not here.
 */
export interface Resource {
    resourceType: string;
    id?: string;
    url?: string;
    version?: string;
    [key: string]: any;
}

export interface SearchParameter {
    // Required fields
    url: string;
    name: string;
    code: string;
    base: string[];
    type: string;
    expression: string;

    // Optional commonly-used fields
    version?: string;
    target?: string[];
    multipleOr?: boolean;
    multipleAnd?: boolean;
    comparator?: Array<"eq" | "ne" | "gt" | "lt" | "ge" | "le" | "sa" | "eb" | "ap">;
    modifier?: Array<
        | "missing"
        | "exact"
        | "contains"
        | "not"
        | "text"
        | "in"
        | "not-in"
        | "below"
        | "above"
        | "type"
        | "identifier"
        | "ofType"
    >;

    // Open for all other FHIR SearchParameter fields
    [key: string]: any;
}

export interface SourceContext {
    id?: string;
    package?: PackageId;
    url?: string;
    path?: string;
}

/**
 * @deprecated Use `patches` (per-phase handlers). Kind-discriminated context for the legacy
 * `preprocessPackage` hook; only the package and resource phases are surfaced to it.
 */
export type PreprocessContext =
    | { kind: "package"; package: PackageId; packageJson: Record<string, unknown> }
    | { kind: "resource"; package: PackageId; resource: Resource };

/** A structured record of a defect-handling action CM took (returned by `report()`). */
export type ReportEntry =
    | {
          kind: "index-recovery";
          package: PackageId;
          reason: "unparseable" | "missing-files";
          recovered: number;
      }
    | { kind: "exclusion"; package: PackageId; url: string; reason: string }
    | { kind: "deprecation"; message: string }
    | { kind: "fetched"; url: string; package: PackageId; from: "catalog" }
    /**
     * A file of a package that is not read as a resource: not JSON, or not readable. In a folder
     * that is scanned it is left out; a file its index lists stays listed — without the version
     * the index does not say — and reading it fails.
     */
    | { kind: "skipped"; file: string; reason: string }
    /**
     * A url was answered from outside its context: the package of the reference is known, and
     * neither it nor a package it depends on has the url — a dependency it does not declare.
     * `package` and `version` are what answered (`Config.choice.outsideContext`).
     */
    | { kind: "outside-context"; url: string; context: PackageId; package?: PackageId; version?: string }
    /**
     * Several packages hold the same version of a url — a publishing error; the one named
     * first in the list of packages (`chosen`) answered.
     */
    | { kind: "same-version"; url: string; version?: string; packages: PackageId[]; chosen?: PackageId }
    /** resolveMissing could not look: the catalog or a download failed, or `maxInstalls` ran out. Not remembered as an absence. */
    | { kind: "fetch-failed"; url: string; package?: { name: string; version: string }; reason: string }
    /** createXverResolver: a type of the source version is neither in the target version nor in the type table; it is left out of the definition of `url`. */
    | { kind: "xver-type-unmatched"; url: string; type: string; reason: string }
    /** createXverResolver: a reference target of `type` is not a resource of the target version (`target: "*"` — none of them is, and `type` is left out of the definition of `url`). */
    | { kind: "xver-target-unmatched"; url: string; type: string; target: string; reason: string };

/** Diagnostics sink passed to patches as their second argument. */
export type PatchReportSink = (entry: ReportEntry) => void;

/** Patch handler for the package phase: transform the package.json, or no-op (`undefined`). */
export type PackagePatch = (
    pkg: PackageId,
    packageJson: Record<string, unknown>,
    report: PatchReportSink,
) => Record<string, unknown> | undefined;

/** Patch handler for the index-entry phase: transform the entry, drop it (`null`), or no-op. */
export type EntryPatch = (pkg: PackageId, entry: IndexEntry, report: PatchReportSink) => IndexEntry | null | undefined;

/** Patch handler for the resource phase: transform the resource, or no-op (`undefined`). */
export type ResourcePatch = (pkg: PackageId, resource: Resource, report: PatchReportSink) => Resource | undefined;

/**
 * A composable set of transform/filter handlers applied to packages, index entries, and
 * resources. Each phase holds a list of handlers run left-to-right; each handler receives
 * its package id, the value being patched (`packageJson` / `entry` / `resource`), and a
 * diagnostics sink, and returns a transformed value or `undefined` for no-op. Drop (`null`)
 * is available **only** at the `entry` phase. This is the normalized form (every phase
 * present); `Config.patches` accepts a `Partial<Patches>`, so callers provide only the
 * phase(s) they care about.
 */
export type Patches = {
    packageJson: PackagePatch[];
    indexEntry: EntryPatch[];
    fhirResource: ResourcePatch[];
};

export type PackageManager = "bun" | "npm";

/**
 * How to treat a package's shipped `.index.json`:
 * - `"use"` (default): trust the shipped index; scan the directory only if it is absent.
 *   A corrupt index is reported (warning) but not worked around.
 * - `"recover"`: use the index, but fall back to a directory scan per-package if the
 *   index is corrupt/incomplete (unparseable, or references files missing on disk).
 * - `"regenerate"`: ignore shipped indexes and always scan the directory.
 */
export type PackageIndexMode = "use" | "recover" | "regenerate";

export interface Config {
    /**
     * The packages: `name@version`, a path to an archive or a folder, an address (`https://…`),
     * or a tag of the registry (`name`, `name@latest`). An address and a tag are asked once and
     * written down in the working directory (`moving/`); they are asked again when the
     * package is named again (`addPackages`) and after `flushCache()`.
     */
    packages: string[];
    /**
     * The directory the manager works in, and owns: its cache records (folders named by 64 hex
     * characters), `archives/`, `locals/`, `resolve-missing/` and a `README.md`. A relative
     * path is resolved when the manager is made.
     */
    workingDir: string;
    registry?: string;
    dropCache?: boolean;
    /** Force a specific package manager; auto-detected when omitted. */
    packageManager?: PackageManager;
    /** Hook to preprocess packages and resources. Receives a discriminated union with `kind` field. */
    preprocessPackage?: (context: PreprocessContext) => PreprocessContext;
    /** Composable patch handlers applied to packages, index entries, and resources (run before `preprocessPackage`). */
    patches?: Partial<Patches>;
    /** How to treat shipped `.index.json` files (default `"use"`). */
    packageIndex?: PackageIndexMode;
    /**
     * @deprecated Use `packageIndex` instead (`true` → `"regenerate"`, `false` → `"use"`).
     * Setting both `packageIndex` and `ignorePackageIndex` throws.
     */
    ignorePackageIndex?: boolean;
    /**
     * Off unless set. With it, a canonical url that no installed package has is looked for in
     * a package catalog; the package found is downloaded and installed the usual way (with
     * its dependencies), and the url is resolved again. Nothing goes to the network without it.
     */
    resolveMissing?: ResolveMissingConfig;
    /**
     * Resources held in memory beside the installed packages — a list, or a Map keyed by
     * canonical url. They are one package (`MEMORY_PACKAGE`, \`#memory@0\`) that is looked in
     * first: a url they have is answered from them, unless the question names another package.
     */
    resources?: Record<string, unknown>[] | Map<string, Record<string, unknown>>;
    /**
     * Resolvers of your own (`createResolver`, or any CanonicalManager), asked in order after
     * `resources` and before the installed packages. A url one of them does not have goes on
     * to the next; any other error is thrown.
     */
    resolvers?: CanonicalManager[];
    /** Do not install the `dependencies` of local packages (`addLocalPackage`). Default false. */
    skipLocalDependencyInstall?: boolean;
    /** A url outside its context, or with more than one answer: answer or fail (`ChoiceConfig`). */
    choice?: ChoiceConfig;
    /**
     * Where the manager keeps what it can compute again (the lists of search parameters):
     * a cache of `@atomic-ehr/core` (`createCache()`), the one an application shares between
     * its libraries. Default: one of the manager's own. The index and the packages are not
     * kept there — they are the manager's state (docs/cache.md).
     */
    cache?: Cache;
}

/**
 * What to do when the rule that chooses the entry of a url (README, "Which entry answers")
 * has more to say than one answer. The defaults answer and say so in `report()`.
 */
export interface ChoiceConfig {
    /**
     * The url is loaded, but the package the reference is written in does not have it and does
     * not depend on a package that has. `"loaded"` (default): the most recent among everything
     * loaded answers, with an `outside-context` entry in `report()`. `"error"`: `OUTSIDE_CONTEXT`.
     * A package the manager does not hold is no context at all: neither applies.
     */
    outsideContext?: "loaded" | "error";
    /**
     * More than one resource could answer — in the package of the reference, in what it depends
     * on, or among everything loaded, whichever step of the rule answers. `"newest"` (default):
     * the most recent version. `"error"`: `AMBIGUOUS`. `"errorIfDifferent"`: `AMBIGUOUS` unless
     * they are the same resource — the same JSON, whatever the order of its keys.
     */
    several?: "newest" | "error" | "errorIfDifferent";
}

export interface ResolveMissingConfig {
    /** The catalog: `<catalog>/catalog?canonical=<url>` names the packages that hold the url. E.g. `https://packages2.fhir.org/packages`. */
    catalog: string;
    /** Only packages for this FHIR version (major.minor) are taken, e.g. `4.0.1`. */
    fhirVersion: string;
    /** How many packages one manager may install this way. Default 10. */
    maxInstalls?: number;
    /** The fetch used for the catalog and the downloads. Default `globalThis.fetch`. */
    fetch?: typeof fetch;
    /**
     * Also take the packages of the FHIR specification itself from the catalog: `hl7.fhir.r<N>.core`
     * and every other part of it (`corexml`, `elements`, `examples`, `expansions`, `search` — any
     * name of the shape `hl7.fhir.r<N>[b].<part>`). Default false: the specification is installed
     * on purpose, never fetched for one url.
     */
    allowCore?: boolean;
}

export interface TgzPackageConfig {
    /** Absolute path to the .tgz archive file */
    archivePath: string;
}

export interface LocalPackageConfig {
    /** Package name for the local package */
    name: PackageName;
    /** Package version for the local package */
    version: PackageVersion;
    /** Absolute path to the local package folder */
    path: string;
    /** Dependencies to install from the registry (`name@version`; a tag or an address is asked each time the package is added). A path is refused: add an archive with `addTgzPackage`, a folder with `addLocalPackage`. */
    dependencies?: string[];
}

export type PackageJson = {
    name: PackageName;
    version: PackageVersion;
    /** Optional: not all packages declare FHIR version (e.g., hl7.fhir.r4.core lacks it) */
    fhirVersions?: string[];
    type?: string;
    canonical?: string;
    dependencies?: Record<string, string>;
    [key: string]: unknown;
};

export type PackageInfo = {
    id: PackageId;
    path: string;
    canonical?: string;
    fhirVersions?: string[];
    packageJson: PackageJson;
};

export interface CanonicalManager {
    init(): Promise<Record<string, PackageId>>;
    destroy(): Promise<void>;
    packages(): Promise<PackageId[]>;
    /** Adds packages to the list. One already there is named again: an archive is read, an address downloaded, a tag asked anew — the same answer builds nothing. */
    addPackages(...packageNames: string[]): Promise<Record<string, PackageId>>;
    addTgzPackage(config: TgzPackageConfig): Promise<PackageId>;
    addLocalPackage(config: LocalPackageConfig): Promise<PackageId>;
    flushCache(): Promise<void>;
    /**
     * Removes from the working directory what this manager does not name: the cache records of
     * other package lists, and the kept copies of archives and local folders, and the fetched
     * archives, that its list no longer has. Returns the absolute paths removed. The answers
     * and `revision()` stay as they are. The manager must be initialized (`NOT_INITIALIZED`).
     * Another manager over the same working directory loses its files: call it when the
     * directory is this manager's alone. A package of the list that lies inside the directory
     * stays, and a link is not followed. A manager with nothing on disk removes nothing.
     */
    prune(): Promise<string[]>;
    /**
     * A number that grows each time what the manager answers may have changed: its index
     * built (`init`, a package added, a package fetched by `resolveMissing`) or dropped
     * (`destroy`, `flushCache`). It never goes back, and asking changes nothing. Who keeps
     * what is computed from an answer keeps it under this number: read before the question
     * and the same after the answer, the answer is of that revision.
     */
    revision(): number;
    resolveEntry(
        canonicalUrl: string,
        options?: {
            package?: PackageName;
            version?: string;
            sourceContext?: SourceContext;
        },
    ): Promise<IndexEntry>;
    resolve(
        canonicalUrl: string,
        options?: {
            package?: PackageName;
            version?: string;
            sourceContext?: SourceContext;
        },
    ): Promise<Resource>;
    read(reference: Reference): Promise<Resource>;
    searchEntries(params: {
        kind?: string;
        url?: string;
        type?: string;
        version?: string;
        package?: PackageId;
    }): Promise<IndexEntry[]>;
    search(params: {
        kind?: string;
        url?: string;
        type?: string;
        version?: string;
        package?: PackageId;
    }): Promise<Resource[]>;
    smartSearch(
        searchTerms: string[],
        filters?: {
            resourceType?: string;
            type?: string;
            kind?: string;
            package?: PackageId;
        },
    ): Promise<IndexEntry[]>;
    getSearchParametersForResource(resourceType: string): Promise<SearchParameter[]>;
    packageJson(packageName: PackageName): Promise<PackageJson>;
    /**
     * Structured record of defect-handling actions (index recoveries, exclusions, deprecation
     * notices). These are emitted only while **building** the index; on a cached run the actions
     * are already baked into the cache, so `report()` returns nothing for them — set
     * `dropCache: true` to rebuild and repopulate the report.
     */
    report(): ReportEntry[];
}
