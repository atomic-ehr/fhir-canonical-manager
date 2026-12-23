/**
 * Cross-version extensions: an element of another FHIR version carried as an extension,
 * `http://hl7.org/fhir/<X.Y>/StructureDefinition/extension-<path>`. No package holds their
 * definitions; the Java validator builds them from the path tables of the package
 * `hl7.fhir.xver-extensions` (`other/xver-paths-<X.Y>.json`, XVerExtensionManagerOld). This
 * resolver does the same and puts them in a chain (`Config.resolvers`): a url it answers is an
 * ordinary StructureDefinition of an extension.
 *
 * Everything it uses is given: the tables (a folder of the installed package, or the tables
 * themselves), the FHIR version of the definitions, the types of that version, the table of
 * type names between versions. It reads no package on its own and goes to no network.
 */

import { randomUUID } from "node:crypto";
import * as afs from "node:fs/promises";
import * as Path from "node:path";
import { createResolver } from "./chain.js";
import { XVER_DEFINITIONS_KEPT, XVER_TABLES_KEPT, XVER_TARGET_TYPES_KEPT } from "./constants.js";
import { FcmError, isNotFound } from "./errors.js";
import { type Cache, cacheOf, ownKeys } from "./kept.js";
import type { CanonicalManager, IndexEntry, PackageId, Reference, ReportEntry, Resource } from "./types/index.js";

/** One element of a path table: its types, or its child elements; `modifier` — a modifier element. */
export interface XverPathEntry {
    /** Type names; `!` before a name: the type existed in R4 (it is taken off). `Reference(A,B|C)` names targets. */
    types?: string[];
    /** Names of the child elements; `!` before a name: the element existed in R4 (taken off). */
    elements?: string[];
    /**
     * The element has the content of another one: `#<path>` (1.4 and later), or `#<name>` (1.0) —
     * a sibling or an element of an ancestor by that name. The definition is built from it; an
     * element that holds itself (`Composition.section.section` → `#Composition.section`) is built
     * once, and inside itself only the url of the sub-extension is fixed.
     */
    ref?: string;
    modifier?: boolean;
}

/** A path table of one FHIR version: element path → its entry. */
export type XverPathTable = Record<string, XverPathEntry | string>;

/** A name of a type in the source version and what it is in the target version. */
export interface XverTypeMapping {
    from: string;
    to: string;
    /** Only for extensions of this version (major.minor, e.g. `1.0`); all when not given. */
    fromVersion?: string;
    /** Only when the definitions are for this version (major.minor); all when not given. */
    toVersion?: string;
}

/**
 * Type names between versions. As the Java validator translates them (translateDataType): for
 * definitions of R2 (`1.0`, `1.4`) `canonical`, `url` → `uri`, `uuid` → `id`; of R3 (`3.0`)
 * `canonical`, `url` → `uri`. Beyond Java: `SimpleQuantity` (a profile of `Quantity` in R3 and
 * R4, the tables of R5 name it as a type) → `Quantity`. Replace it whole with `types` (`[]` —
 * no renames).
 */
export const DEFAULT_XVER_TYPES: readonly XverTypeMapping[] = Object.freeze([
    ...["1.0", "1.4", "3.0"].flatMap((toVersion) => [
        { from: "canonical", to: "uri", toVersion },
        { from: "url", to: "uri", toVersion },
        ...(toVersion === "3.0" ? [] : [{ from: "uuid", to: "id", toVersion }]),
    ]),
    { from: "SimpleQuantity", to: "Quantity" },
]);

/**
 * The address of a cross-version extension: group 1 — the version (major.minor), group 2 —
 * the element path. As the Java validator reads it (XVerExtensionManager.matchingUrl).
 */
export const DEFAULT_XVER_URL = /^http:\/\/hl7\.org\/fhir\/(\d\.\d)\/StructureDefinition\/extension-(.+)$/;

/** The file of the path table of a version in the folder of the tables. */
export const DEFAULT_XVER_TABLE_FILE = (version: string): string => `xver-paths-${version}.json`;

/** What a type name is in the target version: a resource, another type, or nothing. */
export type XverTargetType = "resource" | "type" | undefined;

export interface XverResolverConfig {
    /**
     * The path tables: a folder that holds `xver-paths-<X.Y>.json` (`other/` of an installed
     * `hl7.fhir.xver-extensions`), or the tables by version (`{ "5.0": {...} }`).
     */
    tables: string | Record<string, XverPathTable>;
    /** The FHIR version of the definitions it builds (the version of the resources validated), e.g. `4.0.1`. */
    fhirVersion: string;
    /**
     * What a type name is in `fhirVersion` — a resource, a type, or not there. A type that is
     * not there (after `types`) is left out of the definition and said in `report()`. See
     * `xverTargetTypesOf`.
     */
    targetTypes: (name: string) => XverTargetType | Promise<XverTargetType>;
    /** Type names between versions. Default `DEFAULT_XVER_TYPES`; `[]` — none. */
    types?: readonly XverTypeMapping[];
    /** The package the definitions are said to be from (in their entries); none when not given. */
    package?: PackageId;
    /** The address of a cross-version extension. Default `DEFAULT_XVER_URL`. */
    url?: RegExp;
    /** The file of a version's table in the folder `tables`. Default `DEFAULT_XVER_TABLE_FILE`. */
    tableFile?: (version: string) => string;
    /**
     * Where the tables read, the type kinds asked and the definitions built are kept: a cache
     * of `@atomic-ehr/core` (`createCache()`), the one an application shares between its
     * libraries. Default: one of the resolver's own. `flushCache()` forgets this resolver's.
     */
    cache?: Cache;
}

const CORE = "http://hl7.org/fhir/StructureDefinition/";

/**
 * `targetTypes` from a manager that holds the core package of the target version: a name is
 * a resource or a type when `http://hl7.org/fhir/StructureDefinition/<name>` is there (by the
 * `kind` of the resource read) and is not a profile (`derivation: constraint`, e.g.
 * `SimpleQuantity`). It searches what is installed (`searchEntries`): a name that is not there
 * starts no `resolveMissing`. Nothing is kept here: the resolver keeps the answers (and forgets
 * them on `flushCache`). The manager may be the one the resolver is a part of — pass a function
 * then; it is asked only when a definition is built.
 */
export function xverTargetTypesOf(
    manager: CanonicalManager | (() => CanonicalManager),
): (name: string) => Promise<XverTargetType> {
    return async (name: string): Promise<XverTargetType> => {
        const m = typeof manager === "function" ? manager() : manager;
        const url = `${CORE}${name}`;
        for (const entry of await m.searchEntries({ url })) {
            const sd = await m.read(entry);
            if (sd.derivation === "constraint") continue;
            if (sd.kind === "resource") return "resource";
            if (sd.kind === "primitive-type" || sd.kind === "complex-type") return "type";
        }
        return undefined;
    };
}

const majMin = (version: string): string => version.split(".").slice(0, 2).join(".");
const head = (path: string): string => (path.includes(".") ? path.slice(0, path.lastIndexOf(".")) : path);
const bang = (name: string): string => (name.startsWith("!") ? name.slice(1) : name);
const HAS_TARGETS = new Set(["canonical", "Reference", "CodeableReference"]);
const ID_PREFIX = "xver:";

type ElementDef = Record<string, unknown>;

/**
 * A resolver of cross-version extensions for `Config.resolvers`. A url not of the form, a
 * version without a table, a path not in the table, or one the table lists without types or
 * elements (no change across versions) is `NOT_FOUND`: the chain goes on, and a validator says
 * the extension is not known.
 *
 * A definition, once built, is kept as it is until `flushCache()`: one built while a type name
 * was not known to `targetTypes` keeps that type left out. After installing or changing the
 * packages `targetTypes` reads, call `flushCache()`.
 */
export function createXverResolver(config: XverResolverConfig): CanonicalManager {
    if (!config.tables) throw new FcmError("INVALID_CONFIG", "createXverResolver needs tables");
    if (!config.fhirVersion) throw new FcmError("INVALID_CONFIG", "createXverResolver needs fhirVersion");
    if (typeof config.targetTypes !== "function") {
        throw new FcmError("INVALID_CONFIG", "createXverResolver needs targetTypes");
    }
    const pattern = config.url ?? DEFAULT_XVER_URL;
    const tableFile = config.tableFile ?? DEFAULT_XVER_TABLE_FILE;
    const typeMap = config.types ?? DEFAULT_XVER_TYPES;
    const target = majMin(config.fhirVersion);
    // What is read and built is kept in the cache (the one given or the resolver's own), under
    // keys of this resolver, until flushCache. The same question at once is asked once; an
    // error is never kept.
    const cache = cacheOf(config.cache, "createXverResolver");
    // That a version has no table is an answer too, and is kept: `{}`.
    const tables = cache.namespace<{ table?: XverPathTable }>("fcm.xver.tables", { max: XVER_TABLES_KEPT });
    const kinds = cache.namespace<NonNullable<XverTargetType>>("fcm.xver.targetTypes", {
        max: XVER_TARGET_TYPES_KEPT,
    });
    const built = cache.namespace<Resource>("fcm.xver.definitions", { max: XVER_DEFINITIONS_KEPT });
    const kept = ownKeys(randomUUID());
    // How many times flushCache or destroy dropped what was built (CanonicalManager.revision).
    let flushed = 0;
    const reported = new Map<string, ReportEntry>();

    // What a type name is (config.targetTypes): an answer is kept until flushCache; a miss
    // (`undefined`) and an error are not — the name is asked again next time.
    const targetTypes = (name: string): Promise<XverTargetType> =>
        kinds.getOrSet(kept.key(name), async () => config.targetTypes(name));

    // A table that could not be read is read again next time; a table is kept.
    const tableOf = async (version: string): Promise<XverPathTable | undefined> =>
        (await tables.getOrSet(kept.key(version), async () => ({ table: await loadTable(version) }))).table;
    const loadTable = async (version: string): Promise<XverPathTable | undefined> => {
        if (typeof config.tables !== "string") return config.tables[version];
        const file = Path.join(config.tables, tableFile(version));
        let text: string;
        try {
            text = await afs.readFile(file, "utf8");
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw new FcmError("READ_FAILED", `Cannot read ${file}`, { cause: e });
        }
        try {
            return JSON.parse(text) as XverPathTable;
        } catch (e) {
            throw new FcmError("READ_FAILED", `Cannot parse ${file}`, { cause: e });
        }
    };

    const notFound = (url: string, why: string): never => {
        throw new FcmError("NOT_FOUND", `Cannot resolve canonical URL: ${url} (${why})`);
    };
    const noMatch = (url: string, why: string): never => {
        throw new FcmError("NO_MATCH", `No matching resource found for ${url} (${why})`);
    };

    // A name of 1.0 (`ElementDefinition.name`, one per resource): beside the element and in its
    // ancestors, nearest first; else the one element of the resource of that name that is not
    // itself a ref. More than one, or none: undefined.
    const byName = (
        at: (p: string) => XverPathEntry | undefined,
        paths: () => string[],
        path: string,
        name: string,
    ): string | undefined => {
        const parts = path.split(".");
        for (let i = parts.length - 1; i >= 1; i--) {
            const candidate = `${parts.slice(0, i).join(".")}.${name}`;
            if (candidate !== path && at(candidate)) return candidate;
        }
        const resource = `${parts[0]}.`;
        const named = paths().filter(
            (p) => p.startsWith(resource) && p.endsWith(`.${name}`) && at(p) && at(p)?.ref === undefined,
        );
        return named.length === 1 ? named[0] : undefined;
    };

    // The element a `ref` names: a path, or (1.0) a name (byName). A ref to a ref is followed;
    // a cycle or a miss is undefined.
    const follow = (
        at: (p: string) => XverPathEntry | undefined,
        paths: () => string[],
        path: string,
        own: XverPathEntry,
    ): { path: string; entry: XverPathEntry } | undefined => {
        const seen = new Set<string>([path]);
        let current = { path, entry: own };
        while (current.entry.ref !== undefined) {
            const name = current.entry.ref.replace(/^#/, "");
            let next: string | undefined;
            if (name.includes(".")) next = at(name) ? name : undefined;
            else next = byName(at, paths, current.path, name);
            if (next === undefined || seen.has(next)) return undefined;
            seen.add(next);
            current = { path: next, entry: at(next) as XverPathEntry };
        }
        return current;
    };

    // The version, the path and its entry; a miss is NOT_FOUND (Java: BadVersion, Unknown, Invalid).
    const locate = async (url: string) => {
        const m = pattern.exec(url.replace(/%5Bx%5D/gi, "[x]"));
        if (!m) return notFound(url, "not a cross-version extension");
        const version = m[1] as string;
        const path = m[2] as string;
        const table = await tableOf(version);
        if (!table) return notFound(url, `no path table for FHIR ${version}`);
        const at = (p: string) => (typeof table[p] === "object" ? (table[p] as XverPathEntry) : undefined);
        const own = at(path) ?? at(`${path}[x]`);
        if (!own) return notFound(url, `no element ${path} in FHIR ${version}`);
        const paths = () => Object.keys(table);
        const content = own.ref === undefined ? { path, entry: own } : follow(at, paths, path, own);
        if (!content) return notFound(url, `element ${path} refers to ${own.ref}, not in FHIR ${version}`);
        const entry = content.entry;
        if (!entry.types && !entry.elements) {
            return notFound(url, `element ${path} has not changed across versions`);
        }
        // `modifier` is of the element itself, the content may be of the one it refers to.
        return { version, path, entry, contentPath: content.path, modifier: own.modifier === true, at, paths };
    };

    const entryOf = (url: string): IndexEntry => ({
        id: `${ID_PREFIX}${url}`,
        resourceType: "StructureDefinition",
        indexVersion: 1,
        kind: "complex-type",
        url,
        type: "Extension",
        version: config.fhirVersion,
        ...(config.package && { package: { ...config.package } }),
    });

    const unmatched = (url: string, type: string, version: string) => {
        const key = `${url}\n${type}`;
        if (reported.has(key)) return;
        reported.set(key, {
            kind: "xver-type-unmatched",
            url,
            type,
            reason: `type ${type} of FHIR ${version} is not in FHIR ${target} and has no entry in the type table`,
        });
    };
    const targetUnmatched = (url: string, type: string, targetName: string, why: string) => {
        const key = `${url}\n${type}\n${targetName}`;
        if (reported.has(key)) return;
        reported.set(key, { kind: "xver-target-unmatched", url, type, target: targetName, reason: why });
    };

    // The targets of `source(A,B|C)`, renamed by the table; a target not a resource of the
    // target version is left out and said in report(). `undefined`: every named target is left
    // out, and so is the type — it is not widened to a reference to anything.
    const targetsOf = async (url: string, version: string, source: string, name: string, open: number) => {
        const profiles: string[] = [];
        let named = 0;
        for (const group of name.slice(open + 1, -1).split("|")) {
            for (const t of group.split(",")) {
                const r = t.trim();
                if (!r) continue;
                named++;
                const to = r === "Any" ? "Resource" : rename(r, version);
                if (r === "Any" || (await targetTypes(to)) === "resource") profiles.push(`${CORE}${to}`);
                else {
                    const why = `target ${r} of ${source} in FHIR ${version} is not a resource of FHIR ${target} and has no entry in the type table`;
                    targetUnmatched(url, source, r, why);
                }
            }
        }
        if (named > 0 && profiles.length === 0) {
            const why = `no target of ${name} in FHIR ${version} is a resource of FHIR ${target}; ${source} is left out`;
            targetUnmatched(url, source, "*", why);
            return undefined;
        }
        // Two targets may become one (a rename): each is said once, as in addType.
        return [...new Set(profiles)];
    };

    // One type per code (canonical and url both become uri): the targets are put together; a
    // type without targets takes any.
    const addType = (out: Record<string, unknown>[], type: Record<string, unknown>) => {
        const same = out.find((t) => t.code === type.code);
        if (!same) out.push(type);
        else if (Array.isArray(same.targetProfile) && Array.isArray(type.targetProfile)) {
            same.targetProfile = [...new Set([...same.targetProfile, ...type.targetProfile])];
        } else if (same.targetProfile !== undefined) delete same.targetProfile;
    };

    // The types of value[x]: `!` taken off, renamed by the table, left out when not in the target version.
    const typesOf = async (url: string, version: string, names: string[]) => {
        const out: Record<string, unknown>[] = [];
        for (const raw of names) {
            const name = bang(raw);
            const open = name.indexOf("(");
            const source = open < 0 ? name : name.slice(0, open);
            const code = rename(source, version);
            if ((await targetTypes(code)) === undefined) {
                unmatched(url, source, version);
                continue;
            }
            const type: Record<string, unknown> = { code };
            if (open >= 0 && HAS_TARGETS.has(code)) {
                const profiles = await targetsOf(url, version, source, name, open);
                if (profiles === undefined) continue;
                if (profiles.length > 0) type.targetProfile = profiles;
            }
            addType(out, type);
        }
        return out;
    };
    const rename = (name: string, version: string): string =>
        typeMap.find(
            (t) =>
                t.from === name &&
                (t.fromVersion === undefined || t.fromVersion === version) &&
                (t.toVersion === undefined || t.toVersion === target),
        )?.to ?? name;

    const valueElement = async (url: string, version: string, id: string, path: string, names: string[]) => {
        const type = await typesOf(url, version, names);
        // No type of it is in the target version: no value is allowed.
        if (type.length === 0) return { id: `${id}.value[x]`, path: `${path}.value[x]`, max: "0" };
        return { id: `${id}.value[x]`, path: `${path}.value[x]`, min: 1, type };
    };

    const build = async (url: string): Promise<Resource> => {
        const { version, path, entry, contentPath, modifier, at, paths } = await locate(url);
        const elements: ElementDef[] = [];
        if (modifier) elements.push({ id: "Extension", path: "Extension", isModifier: true });
        // The elements whose content is being built: one met again inside itself (through a
        // ref) has only its url fixed, as the Java validator does.
        const open = new Set<string>([contentPath]);
        const contents = async (apath: string, name: string, child: XverPathEntry, id: string, p: string) => {
            const slice = name.replace("[x]", "");
            const sid = `${id}:${slice}`;
            elements.push({ id: sid, path: p, sliceName: slice });
            const content = child.ref === undefined ? { path: apath, entry: child } : follow(at, paths, apath, child);
            const own: XverPathEntry = content && !open.has(content.path) ? content.entry : {};
            const entered = content !== undefined && own === content.entry;
            if (entered) open.add(content.path);
            if (own.types) {
                elements.push({ id: `${sid}.extension`, path: `${p}.extension`, max: "0" });
                elements.push({ id: `${sid}.url`, path: `${p}.url`, fixedUri: slice });
                elements.push(await valueElement(url, version, sid, p, own.types));
            } else if (own.elements) {
                await children((content as { path: string }).path, own.elements, `${sid}.extension`, `${p}.extension`);
                elements.push({ id: `${sid}.url`, path: `${p}.url`, fixedUri: slice });
                elements.push({ id: `${sid}.value[x]`, path: `${p}.value[x]`, max: "0" });
            } else {
                elements.push({ id: `${sid}.url`, path: `${p}.url`, fixedUri: slice });
            }
            if (entered) open.delete(content.path);
        };
        const children = async (apath: string, names: string[], id: string, p: string) => {
            for (const raw of names) {
                const name = bang(raw);
                const child = at(`${apath}.${name}`);
                if (child) await contents(`${apath}.${name}`, name, child, id, p);
            }
        };
        if (entry.types) {
            elements.push({ id: "Extension.extension", path: "Extension.extension", max: "0" });
            elements.push({ id: "Extension.url", path: "Extension.url", fixedUri: url });
            elements.push(await valueElement(url, version, "Extension", "Extension", entry.types));
        } else {
            await children(contentPath, entry.elements ?? [], "Extension.extension", "Extension.extension");
            elements.push({ id: "Extension.url", path: "Extension.url", fixedUri: url });
            elements.push({ id: "Extension.value[x]", path: "Extension.value[x]", max: "0" });
        }
        return {
            resourceType: "StructureDefinition",
            id: `xver-${version}-${path}`.replace(/[^A-Za-z0-9\-.]/g, "-").slice(0, 64),
            url,
            version: config.fhirVersion,
            name: `Extension-${version}-${path}`,
            title: `Extension Definition for ${path} for Version ${version}`,
            status: "active",
            experimental: false,
            publisher: "FHIR Project",
            purpose:
                "Defined so the validator can validate cross version extensions (see http://hl7.org/fhir/versions.html#extensions)",
            fhirVersion: config.fhirVersion,
            kind: "complex-type",
            abstract: false,
            context: [{ type: "element", expression: head(path) }],
            type: "Extension",
            baseDefinition: `${CORE}Extension`,
            derivation: "constraint",
            differential: { element: elements },
        };
    };

    // A miss is asked again (the answer is cheap), a definition is kept.
    const definition = (url: string): Promise<Resource> => built.getOrSet(kept.key(url), () => build(url));

    // The definitions are of `fhirVersion` and of `package` (none when not given): a question
    // for another version or package is not this resolver's, and nothing is built for it.
    // This resolver's keys only — the cache may be shared. At once; what is being read or built
    // meanwhile is given to who asked and not kept.
    const forget = (): void => {
        void tables.deleteWhere(kept.mine);
        void kinds.deleteWhere(kept.mine);
        void built.deleteWhere(kept.mine);
        flushed += 1;
    };
    const resolver = createResolver({
        resolveEntry: async (url, options) => {
            // Located first (no definition is built for it): a url it does not have is NOT_FOUND;
            // one it has, asked for in another package or version, is NO_MATCH, as a manager says.
            await locate(url);
            if (options?.package !== undefined && options.package !== config.package?.name) {
                return noMatch(url, `not in package ${options.package}`);
            }
            if (options?.version !== undefined && options.version !== config.fhirVersion) {
                return noMatch(url, `not of version ${options.version}`);
            }
            await definition(url);
            return entryOf(url);
        },
        read: async (reference: Reference) => {
            if (!reference.id.startsWith(ID_PREFIX)) {
                throw new FcmError("INVALID_REFERENCE", `Unknown reference ${reference.id}`);
            }
            // A copy: a caller that changes what it read does not change the next answer.
            return structuredClone(await definition(reference.id.slice(ID_PREFIX.length)));
        },
        searchEntries: async (params) => {
            if (!params.url) return [];
            if (params.kind && params.kind !== "complex-type") return [];
            if (params.type && params.type !== "Extension") return [];
            if (params.version !== undefined && params.version !== config.fhirVersion) return [];
            if (
                params.package &&
                (params.package.name !== config.package?.name || params.package.version !== config.package?.version)
            ) {
                return [];
            }
            try {
                await definition(params.url);
            } catch (e) {
                if (isNotFound(e)) return [];
                throw e;
            }
            return [entryOf(params.url)];
        },
    });
    return {
        ...resolver,
        // The tables, the type kinds and the definitions are read and built again; what
        // report() said stays.
        flushCache: async () => forget(),
        // A resolver that is done leaves nothing of its own in a cache it shares. Asked again
        // it reads and builds again.
        destroy: async () => forget(),
        // A definition built again may be another one: the tables or the types were read anew.
        revision: () => flushed,
        report: () => [...reported.values()],
    };
}
