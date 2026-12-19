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

import * as afs from "node:fs/promises";
import * as Path from "node:path";
import { createResolver } from "./chain.js";
import { FcmError, isNotFound } from "./errors.js";
import type { CanonicalManager, IndexEntry, PackageId, Reference, ReportEntry, Resource } from "./types/index.js";

/** One element of a path table: its types, or its child elements; `modifier` — a modifier element. */
export interface XverPathEntry {
    /** Type names; `!` before a name: the type existed in R4 (it is taken off). `Reference(A,B|C)` names targets. */
    types?: string[];
    /** Names of the child elements; `!` before a name: the element existed in R4 (taken off). */
    elements?: string[];
    /** The content is a matter of context; only the url of the sub-extension is fixed. */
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
}

const CORE = "http://hl7.org/fhir/StructureDefinition/";

/**
 * `targetTypes` from a manager that holds the core package of the target version: a name is
 * a resource or a type when `http://hl7.org/fhir/StructureDefinition/<name>` is there (by its
 * `kind`) and is not a profile (`derivation: constraint`, e.g. `SimpleQuantity`). The manager may
 * be the one the resolver is a part of — pass a function then; it is asked only when a
 * definition is built.
 */
export function xverTargetTypesOf(
    manager: CanonicalManager | (() => CanonicalManager),
): (name: string) => Promise<XverTargetType> {
    return async (name) => {
        const m = typeof manager === "function" ? manager() : manager;
        try {
            const entry = await m.resolveEntry(`${CORE}${name}`);
            if ((await m.read(entry)).derivation === "constraint") return undefined;
            if (entry.kind === "resource") return "resource";
            if (entry.kind === "primitive-type" || entry.kind === "complex-type") return "type";
            return undefined;
        } catch (e) {
            if (isNotFound(e)) return undefined;
            throw e;
        }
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
    const tables = new Map<string, Promise<XverPathTable | undefined>>();
    const built = new Map<string, Promise<Resource>>();
    const reported = new Map<string, ReportEntry>();

    const tableOf = (version: string): Promise<XverPathTable | undefined> => {
        let table = tables.get(version);
        if (!table) {
            table = loadTable(version);
            tables.set(version, table);
        }
        return table;
    };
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

    // The version, the path and its entry; a miss is NOT_FOUND (Java: BadVersion, Unknown, Invalid).
    const locate = async (url: string) => {
        const m = pattern.exec(url.replace(/%5Bx%5D/g, "[x]"));
        if (!m) return notFound(url, "not a cross-version extension");
        const version = m[1] as string;
        const path = m[2] as string;
        const table = await tableOf(version);
        if (!table) return notFound(url, `no path table for FHIR ${version}`);
        const at = (p: string) => (typeof table[p] === "object" ? (table[p] as XverPathEntry) : undefined);
        const entry = at(path) ?? at(`${path}[x]`);
        if (!entry) return notFound(url, `no element ${path} in FHIR ${version}`);
        if (!entry.types && !entry.elements) {
            return notFound(url, `element ${path} has not changed across versions`);
        }
        return { version, path, entry, at };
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

    // The types of value[x]: `!` taken off, renamed by the table, left out when not in the target version.
    const typesOf = async (url: string, version: string, names: string[]) => {
        const out: Record<string, unknown>[] = [];
        for (const raw of names) {
            const name = bang(raw);
            const open = name.indexOf("(");
            const source = open < 0 ? name : name.slice(0, open);
            const code = rename(source, version);
            if ((await config.targetTypes(code)) === undefined) {
                unmatched(url, source, version);
                continue;
            }
            const type: Record<string, unknown> = { code };
            if (open >= 0 && HAS_TARGETS.has(code)) {
                const profiles: string[] = [];
                for (const group of name.slice(open + 1, -1).split("|")) {
                    for (const t of group.split(",")) {
                        const r = t.trim();
                        if (r === "Any") profiles.push(`${CORE}Resource`);
                        else if ((await config.targetTypes(r)) === "resource") profiles.push(`${CORE}${r}`);
                    }
                }
                if (profiles.length > 0) type.targetProfile = profiles;
            }
            out.push(type);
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
        const { version, path, entry, at } = await locate(url);
        const elements: ElementDef[] = [];
        if (entry.modifier === true) elements.push({ id: "Extension", path: "Extension", isModifier: true });
        const contents = async (apath: string, name: string, own: XverPathEntry, id: string, p: string) => {
            const slice = name.replace("[x]", "");
            const sid = `${id}:${slice}`;
            elements.push({ id: sid, path: p, sliceName: slice });
            if (own.types) {
                elements.push({ id: `${sid}.extension`, path: `${p}.extension`, max: "0" });
                elements.push({ id: `${sid}.url`, path: `${p}.url`, fixedUri: slice });
                elements.push(await valueElement(url, version, sid, p, own.types));
            } else if (own.elements) {
                await children(apath, own.elements, `${sid}.extension`, `${p}.extension`);
                elements.push({ id: `${sid}.url`, path: `${p}.url`, fixedUri: slice });
                elements.push({ id: `${sid}.value[x]`, path: `${p}.value[x]`, max: "0" });
            } else {
                elements.push({ id: `${sid}.url`, path: `${p}.url`, fixedUri: slice });
            }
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
            await children(path, entry.elements ?? [], "Extension.extension", "Extension.extension");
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

    const definition = (url: string): Promise<Resource> => {
        let sd = built.get(url);
        if (!sd) {
            sd = build(url);
            // A miss is asked again (the answer is cheap), a definition is kept.
            sd.catch(() => built.delete(url));
            built.set(url, sd);
        }
        return sd;
    };

    const resolver = createResolver({
        resolveEntry: async (url, options) => {
            if (options?.package && options.package !== config.package?.name) {
                return notFound(url, `not in package ${options.package}`);
            }
            await definition(url);
            return entryOf(url);
        },
        read: async (reference: Reference) => {
            if (!reference.id.startsWith(ID_PREFIX)) {
                throw new FcmError("INVALID_REFERENCE", `Unknown reference ${reference.id}`);
            }
            return definition(reference.id.slice(ID_PREFIX.length));
        },
        searchEntries: async (params) => {
            if (!params.url) return [];
            if (params.kind && params.kind !== "complex-type") return [];
            if (params.type && params.type !== "Extension") return [];
            try {
                await definition(params.url);
            } catch (e) {
                if (isNotFound(e)) return [];
                throw e;
            }
            return [entryOf(params.url)];
        },
    });
    return { ...resolver, report: () => [...reported.values()] };
}
