import { describe, expect, test } from "bun:test";
import * as afs from "node:fs/promises";
import * as os from "node:os";
import * as Path from "node:path";
import {
    chainManagers,
    createMemoryManager,
    createResolver,
    createXverResolver,
    DEFAULT_XVER_TYPES,
    FcmError,
    isFcmError,
    withMemoryResources,
    type XverPathTable,
    type XverTargetType,
    xverTargetTypesOf,
} from "../../src";

const caught = async (p: Promise<unknown>): Promise<unknown> => {
    try {
        await p;
    } catch (e) {
        return e;
    }
    throw new Error("expected a rejection");
};

// The target version (R4) as far as these tests need it.
const R4: Record<string, XverTargetType> = {
    Patient: "resource",
    RelatedPerson: "resource",
    Organization: "resource",
    Observation: "resource",
    CodeableConcept: "type",
    boolean: "type",
    dateTime: "type",
    code: "type",
    string: "type",
    uri: "type",
    id: "type",
    Reference: "type",
    canonical: "type",
    url: "type",
    uuid: "type",
    Quantity: "type",
};
const targetTypes = (name: string) => R4[name];

const T50: XverPathTable = {
    doco: "Each non-primitive element is listed with either a type or a list of elements.",
    "Patient.contact": { elements: ["!relationship", "!name", "nosuch"] },
    "Patient.contact.relationship": { types: ["!CodeableConcept"] },
    "Patient.contact.name": { types: ["!string"] },
    "Patient.deceased[x]": { modifier: true, types: ["!boolean", "!dateTime"] },
    "Patient.link.other": { types: ["!Reference(Patient,RelatedPerson|Any)"] },
    "Patient.gender": {},
    "Coverage.paymentBy": { elements: ["party", "responsibility"] },
    "Coverage.paymentBy.party": { types: ["Reference(Patient,RelatedPerson,Organization)"] },
    "Coverage.paymentBy.responsibility": { types: ["string"] },
    "Encounter.virtualService": { types: ["VirtualServiceDetail"] },
    "Observation.focus": { types: ["!Reference(Any)", "CodeableReference(Observation)"] },
    "Library.relatedArtifact.resource": { types: ["canonical(Any)"] },
    "Task.identifier.system": { types: ["url", "uuid"] },
    "Dosage.maxDosePerLifetime": { types: ["!SimpleQuantity"] },
};
const T30: XverPathTable = {
    "Patient.animal": { modifier: true, elements: ["species", "breed"] },
    "Patient.animal.species": { types: ["CodeableConcept"] },
    "Patient.animal.breed": { types: ["CodeableConcept"] },
    "Library.url": { types: ["uri"] },
};
const U = (v: string, path: string) => `http://hl7.org/fhir/${v}/StructureDefinition/extension-${path}`;

const resolver = (extra: Partial<Parameters<typeof createXverResolver>[0]> = {}) =>
    createXverResolver({ tables: { "5.0": T50, "3.0": T30 }, fhirVersion: "4.0.1", targetTypes, ...extra });

const elements = (sd: Record<string, any>) => sd.differential.element as Record<string, any>[];
const at = (sd: Record<string, any>, id: string): Record<string, any> | undefined =>
    elements(sd).find((e) => e.id === id);
const type = (sd: Record<string, any>, id: string) => at(sd, id)?.type;

describe("createXverResolver", () => {
    test("a simple element: context is the parent, value[x] has the types with ! taken off", async () => {
        const url = U("5.0", "Patient.contact.relationship");
        const sd = await resolver().resolve(url);
        expect(sd.resourceType).toBe("StructureDefinition");
        expect(sd.url).toBe(url);
        expect(sd.type).toBe("Extension");
        expect(sd.derivation).toBe("constraint");
        expect(sd.baseDefinition).toBe("http://hl7.org/fhir/StructureDefinition/Extension");
        expect(sd.fhirVersion).toBe("4.0.1");
        expect(sd.context).toEqual([{ type: "element", expression: "Patient.contact" }]);
        expect(at(sd, "Extension.extension")).toMatchObject({ max: "0" });
        expect(at(sd, "Extension.url")).toMatchObject({ fixedUri: url });
        expect(at(sd, "Extension.value[x]")).toMatchObject({ min: 1, type: [{ code: "CodeableConcept" }] });
        expect(at(sd, "Extension")).toBeUndefined();
    });

    test("a modifier element: isModifier on the root; [x] found without it and through %5Bx%5D", async () => {
        const sd = await resolver().resolve(U("5.0", "Patient.deceased"));
        expect(at(sd, "Extension")).toMatchObject({ isModifier: true });
        expect(type(sd, "Extension.value[x]")).toEqual([{ code: "boolean" }, { code: "dateTime" }]);
        const encoded = await resolver().resolve(U("5.0", "Patient.deceased%5Bx%5D"));
        expect(at(encoded, "Extension")).toMatchObject({ isModifier: true });
    });

    test("a complex element: a slice per child known to the table, ! taken off, value[x] max 0", async () => {
        const sd = await resolver().resolve(U("5.0", "Patient.contact"));
        expect(sd.context).toEqual([{ type: "element", expression: "Patient" }]);
        const slices = elements(sd)
            .filter((e) => e.sliceName)
            .map((e) => e.sliceName);
        expect(slices).toEqual(["relationship", "name"]);
        expect(at(sd, "Extension.extension:relationship.url")).toMatchObject({ fixedUri: "relationship" });
        expect(at(sd, "Extension.extension:relationship.value[x]")).toMatchObject({
            min: 1,
            type: [{ code: "CodeableConcept" }],
        });
        expect(at(sd, "Extension.value[x]")).toMatchObject({ max: "0" });
        expect(at(sd, "Extension.url")).toMatchObject({ fixedUri: U("5.0", "Patient.contact") });
    });

    test("reference targets: resources of the target version, Any → Resource", async () => {
        const sd = await resolver().resolve(U("5.0", "Patient.link.other"));
        expect(type(sd, "Extension.value[x]")).toEqual([
            {
                code: "Reference",
                targetProfile: [
                    "http://hl7.org/fhir/StructureDefinition/Patient",
                    "http://hl7.org/fhir/StructureDefinition/RelatedPerson",
                    "http://hl7.org/fhir/StructureDefinition/Resource",
                ],
            },
        ]);
    });

    test("a miss is NOT_FOUND: another url, no table, no path, no change", async () => {
        const r = resolver();
        for (const url of [
            "http://example.org/StructureDefinition/x",
            U("9.9", "Patient.contact"),
            U("5.0", "Patient.nosuch"),
            U("5.0", "Patient"),
            U("5.0", "Patient.gender"),
        ]) {
            const e = await caught(r.resolveEntry(url));
            expect(isFcmError(e, "NOT_FOUND")).toBe(true);
            expect(await r.searchEntries({ url })).toEqual([]);
        }
    });

    test("an entry it gave reads back; another package is not asked", async () => {
        const r = resolver({ package: { name: "hl7.fhir.xver-extensions", version: "0.1.0" } });
        const url = U("3.0", "Patient.animal");
        const entry = await r.resolveEntry(url);
        expect(entry).toMatchObject({ url, type: "Extension", package: { name: "hl7.fhir.xver-extensions" } });
        expect((await r.read(entry)).url).toBe(url);
        expect((await r.searchEntries({ url }))[0]?.url).toBe(url);
        // A url it has, asked for in another package: NO_MATCH, as a manager says it.
        expect(isFcmError(await caught(r.resolveEntry(url, { package: "other" })), "NO_MATCH")).toBe(true);
        expect(
            isFcmError(await caught(r.read({ id: "x", resourceType: "StructureDefinition" })), "INVALID_REFERENCE"),
        ).toBe(true);
    });

    test("tables from a folder: xver-paths-<X.Y>.json, a version without a file is NOT_FOUND", async () => {
        const dir = await afs.mkdtemp(Path.join(os.tmpdir(), "fcm-xver-"));
        try {
            await afs.writeFile(Path.join(dir, "xver-paths-3.0.json"), JSON.stringify(T30));
            const r = createXverResolver({ tables: dir, fhirVersion: "4.0.1", targetTypes });
            const sd = await r.resolve(U("3.0", "Patient.animal.breed"));
            expect(type(sd, "Extension.value[x]")).toEqual([{ code: "CodeableConcept" }]);
            expect(isFcmError(await caught(r.resolveEntry(U("5.0", "Patient.contact"))), "NOT_FOUND")).toBe(true);
            await afs.writeFile(Path.join(dir, "xver-paths-1.0.json"), "{");
            expect(isFcmError(await caught(r.resolveEntry(U("1.0", "Patient.animal"))), "READ_FAILED")).toBe(true);
        } finally {
            await afs.rm(dir, { recursive: true, force: true });
        }
    });

    test("needs tables, fhirVersion and targetTypes", () => {
        expect(() => createXverResolver({ tables: {}, fhirVersion: "", targetTypes })).toThrow(FcmError);
        expect(() => createXverResolver({ tables: {}, fhirVersion: "4.0.1" } as never)).toThrow(FcmError);
    });
});

describe("createXverResolver types", () => {
    test("the default table: canonical, url → uri for R3 definitions; uuid → id for R2", async () => {
        expect(DEFAULT_XVER_TYPES.length).toBe(9);
        const r3 = createXverResolver({ tables: { "5.0": T50 }, fhirVersion: "3.0.2", targetTypes });
        expect(type(await r3.resolve(U("5.0", "Task.identifier.system")), "Extension.value[x]")).toEqual([
            { code: "uri" },
            { code: "uuid" },
        ]);
        const r2 = createXverResolver({ tables: { "5.0": T50 }, fhirVersion: "1.0.2", targetTypes });
        expect(type(await r2.resolve(U("5.0", "Task.identifier.system")), "Extension.value[x]")).toEqual([
            { code: "uri" },
            { code: "id" },
        ]);
        // R4 keeps the names.
        expect(type(await resolver().resolve(U("5.0", "Task.identifier.system")), "Extension.value[x]")).toEqual([
            { code: "url" },
            { code: "uuid" },
        ]);
    });

    test("the default table: SimpleQuantity → Quantity", async () => {
        expect(type(await resolver().resolve(U("5.0", "Dosage.maxDosePerLifetime")), "Extension.value[x]")).toEqual([
            { code: "Quantity" },
        ]);
    });

    test("a table of your own replaces the default whole", async () => {
        const r = resolver({ types: [{ from: "url", to: "string", fromVersion: "5.0" }] });
        expect(type(await r.resolve(U("5.0", "Task.identifier.system")), "Extension.value[x]")).toEqual([
            { code: "string" },
            { code: "uuid" },
        ]);
        const r3 = createXverResolver({ tables: { "5.0": T50 }, fhirVersion: "3.0.2", targetTypes, types: [] });
        expect(type(await r3.resolve(U("5.0", "Task.identifier.system")), "Extension.value[x]")).toEqual([
            { code: "url" },
            { code: "uuid" },
        ]);
    });

    test("a type with no pair and no entry is left out and said in report()", async () => {
        const r = resolver();
        const focus = U("5.0", "Observation.focus");
        expect(type(await r.resolve(focus), "Extension.value[x]")).toEqual([
            { code: "Reference", targetProfile: ["http://hl7.org/fhir/StructureDefinition/Resource"] },
        ]);
        // No type is left: no value is allowed.
        const vs = U("5.0", "Encounter.virtualService");
        expect(at(await r.resolve(vs), "Extension.value[x]")).toMatchObject({ max: "0" });
        expect(type(await r.resolve(vs), "Extension.value[x]")).toBeUndefined();
        await r.resolve(focus);
        expect(r.report()).toEqual([
            {
                kind: "xver-type-unmatched",
                url: focus,
                type: "CodeableReference",
                reason: "type CodeableReference of FHIR 5.0 is not in FHIR 4.0 and has no entry in the type table",
            },
            {
                kind: "xver-type-unmatched",
                url: vs,
                type: "VirtualServiceDetail",
                reason: "type VirtualServiceDetail of FHIR 5.0 is not in FHIR 4.0 and has no entry in the type table",
            },
        ]);
    });

    test("a table entry gives a type a pair", async () => {
        const r = resolver({ types: [{ from: "CodeableReference", to: "Reference" }] });
        // One type per code (an element may not list a code twice): the targets are put together.
        expect(type(await r.resolve(U("5.0", "Observation.focus")), "Extension.value[x]")).toEqual([
            {
                code: "Reference",
                targetProfile: [
                    "http://hl7.org/fhir/StructureDefinition/Resource",
                    "http://hl7.org/fhir/StructureDefinition/Observation",
                ],
            },
        ]);
        expect(r.report()).toEqual([]);
    });
});

describe("createXverResolver in a chain", () => {
    const core = (name: string, kind: string) => ({
        resourceType: "StructureDefinition",
        url: `http://hl7.org/fhir/StructureDefinition/${name}`,
        name,
        kind,
        type: name,
    });

    test("Config.resolvers order: resources, then xver; targetTypes from the chain itself", async () => {
        const packages = createMemoryManager({
            packages: [
                {
                    name: "hl7.fhir.r4.core",
                    version: "4.0.1",
                    resources: [
                        core("CodeableConcept", "complex-type"),
                        core("Patient", "resource"),
                        { ...core("SimpleQuantity", "complex-type"), type: "Quantity", derivation: "constraint" },
                    ],
                },
            ],
        });
        let chain = packages;
        const xver = createXverResolver({
            tables: { "3.0": T30 },
            fhirVersion: "4.0.1",
            targetTypes: xverTargetTypesOf(() => chain),
        });
        chain = chainManagers(xver, packages);
        await chain.init();
        const sd = await chain.resolve(U("3.0", "Patient.animal.breed"));
        expect(type(sd, "Extension.value[x]")).toEqual([{ code: "CodeableConcept" }]);
        // Library.url of 3.0 is uri — not in this core: left out.
        const lib = await chain.resolve(U("3.0", "Library.url"));
        expect(at(lib, "Extension.value[x]")).toMatchObject({ max: "0" });
        expect(chain.report().map((e) => e.kind)).toEqual(["xver-type-unmatched"]);
        // A profile of the core is not a type.
        expect(await xverTargetTypesOf(chain)("SimpleQuantity")).toBeUndefined();
        expect(await xverTargetTypesOf(chain)("Patient")).toBe("resource");
        expect(await xverTargetTypesOf(chain)("CodeableConcept")).toBe("type");
        // A resource in memory with the same url answers first.
        const own = { ...core("X", "complex-type"), url: U("3.0", "Patient.animal.breed") };
        const layered = withMemoryResources(chain, [own]);
        await layered.init();
        expect((await layered.resolve(U("3.0", "Patient.animal.breed"))).name).toBe("X");
    });
});

describe("createXverResolver: review FHIR-83", () => {
    test("a version or package it does not give is NO_MATCH, nothing taken from the next in the chain", async () => {
        const r = resolver({ package: { name: "hl7.fhir.xver-extensions", version: "0.1.0" } });
        const url = U("5.0", "Patient.contact.relationship");
        expect(isFcmError(await caught(r.resolveEntry(url, { version: "5.0.0" })), "NO_MATCH")).toBe(true);
        expect(isFcmError(await caught(r.resolveEntry(url, { package: "other" })), "NO_MATCH")).toBe(true);
        expect((await r.resolveEntry(url, { version: "4.0.1" })).url).toBe(url);
        expect(await r.searchEntries({ url, version: "5.0.0" })).toEqual([]);
        expect(await r.searchEntries({ url, package: { name: "other", version: "1.0.0" } })).toEqual([]);
        expect(await r.searchEntries({ url, package: { name: "hl7.fhir.xver-extensions", version: "9.9.9" } })).toEqual(
            [],
        );
        expect(
            (
                await r.searchEntries({
                    url,
                    version: "4.0.1",
                    package: { name: "hl7.fhir.xver-extensions", version: "0.1.0" },
                })
            ).length,
        ).toBe(1);
        // A definition of that url in 5.0.0 further down the chain answers a question for 5.0.0.
        const other = createMemoryManager({
            packages: [
                {
                    name: "other",
                    version: "1.0.0",
                    resources: [{ resourceType: "StructureDefinition", url, version: "5.0.0", name: "Other" }],
                },
            ],
        });
        const chain = chainManagers(r, other);
        await chain.init();
        expect((await chain.resolve(url, { version: "5.0.0" })).name).toBe("Other");
        expect((await chain.resolve(url, { package: "other" })).name).toBe("Other");
        expect((await chain.resolve(url)).name).toBe("Extension-5.0-Patient.contact.relationship");
        const found = await chain.searchEntries({ url, version: "5.0.0" });
        expect(found.map((e) => e.version)).toEqual(["5.0.0"]);
    });

    test("a reference target not in the target version is said in report(); none left — the type is left out", async () => {
        const tables = {
            "5.0": {
                "ArtifactAssessment.citeAs[x]": { types: ["Reference(Citation)", "markdown"] },
                "Observation.subject": { types: ["Reference(Patient,Citation|Organization)"] },
                "Observation.basedOn": { types: ["Reference(Foo)"] },
            },
        };
        const types = (n: string) => ({ ...R4, markdown: "type" as const })[n];
        const r = resolver({ tables, targetTypes: types });
        const cite = U("5.0", "ArtifactAssessment.citeAs");
        // Not widened to a Reference to anything.
        expect(type(await r.resolve(cite), "Extension.value[x]")).toEqual([{ code: "markdown" }]);
        const subject = U("5.0", "Observation.subject");
        expect(type(await r.resolve(subject), "Extension.value[x]")).toEqual([
            {
                code: "Reference",
                targetProfile: [
                    "http://hl7.org/fhir/StructureDefinition/Patient",
                    "http://hl7.org/fhir/StructureDefinition/Organization",
                ],
            },
        ]);
        expect(r.report()).toEqual([
            {
                kind: "xver-target-unmatched",
                url: cite,
                type: "Reference",
                target: "Citation",
                reason: "target Citation of Reference in FHIR 5.0 is not a resource of FHIR 4.0 and has no entry in the type table",
            },
            {
                kind: "xver-target-unmatched",
                url: cite,
                type: "Reference",
                target: "*",
                reason: "no target of Reference(Citation) in FHIR 5.0 is a resource of FHIR 4.0; Reference is left out",
            },
            {
                kind: "xver-target-unmatched",
                url: subject,
                type: "Reference",
                target: "Citation",
                reason: "target Citation of Reference in FHIR 5.0 is not a resource of FHIR 4.0 and has no entry in the type table",
            },
        ]);
        // The type table names targets too.
        const renamed = resolver({ tables, targetTypes: types, types: [{ from: "Foo", to: "Observation" }] });
        expect(type(await renamed.resolve(U("5.0", "Observation.basedOn")), "Extension.value[x]")).toEqual([
            { code: "Reference", targetProfile: ["http://hl7.org/fhir/StructureDefinition/Observation"] },
        ]);
        expect(renamed.report()).toEqual([]);
    });

    test("canonical, url and uri that become one type are one type", async () => {
        const r = resolver({
            tables: { "5.0": { "Library.url": { types: ["uri", "url", "canonical(Library)"] } } },
            fhirVersion: "3.0.2",
        });
        expect(type(await r.resolve(U("5.0", "Library.url")), "Extension.value[x]")).toEqual([{ code: "uri" }]);
    });

    test("a table that could not be read is read again; flushCache reads the tables and builds again", async () => {
        const dir = await afs.mkdtemp(Path.join(os.tmpdir(), "fcm-xver-"));
        try {
            const file = Path.join(dir, "xver-paths-5.0.json");
            await afs.writeFile(file, "{ not json");
            const r = resolver({ tables: dir });
            const url = U("5.0", "Patient.contact.name");
            expect(isFcmError(await caught(r.resolve(url)), "READ_FAILED")).toBe(true);
            await afs.writeFile(file, JSON.stringify({ "Patient.contact.name": { types: ["string"] } }));
            expect(type(await r.resolve(url), "Extension.value[x]")).toEqual([{ code: "string" }]);
            await afs.writeFile(file, JSON.stringify({ "Patient.contact.name": { types: ["code"] } }));
            expect(type(await r.resolve(url), "Extension.value[x]")).toEqual([{ code: "string" }]);
            await r.flushCache();
            expect(type(await r.resolve(url), "Extension.value[x]")).toEqual([{ code: "code" }]);
        } finally {
            await afs.rm(dir, { recursive: true, force: true });
        }
    });

    test("what is read is a copy: a change to it is not seen by the next caller", async () => {
        const r = resolver();
        const url = U("5.0", "Patient.contact.relationship");
        const first = await r.resolve(url);
        first.url = "changed";
        elements(first).length = 0;
        const entry = await r.resolveEntry(url);
        const again = await r.read(entry);
        expect(again.url).toBe(url);
        expect(elements(again).length).toBeGreaterThan(0);
        expect((await r.resolve(url)).url).toBe(url);
    });

    test("xverTargetTypesOf: kind of the resource read, installed only (no resolveMissing), nothing kept", async () => {
        const held: Record<string, Record<string, unknown>> = {
            Patient: { kind: "resource" },
            Ratio: { kind: "complex-type" },
        };
        let searched = 0;
        const stub = createResolver({
            resolveEntry: async () => {
                throw new Error("resolveEntry may install a package (resolveMissing): not to be asked");
            },
            read: async (ref) => ({ resourceType: "StructureDefinition", id: ref.id, ...held[ref.id] }),
            searchEntries: async (params) => {
                searched++;
                const name = (params.url ?? "").split("/").pop() as string;
                if (!held[name]) return [];
                // The entry says another kind: the resource is the answer.
                return [
                    {
                        id: name,
                        resourceType: "StructureDefinition",
                        indexVersion: 1,
                        url: params.url,
                        kind: "logical",
                    },
                ];
            },
        });
        const types = xverTargetTypesOf(stub);
        expect(await types("Patient")).toBe("resource");
        expect(await types("Ratio")).toBe("type");
        expect(await types("Citation")).toBeUndefined();
        expect(await types("Patient")).toBe("resource");
        expect(await types("Citation")).toBeUndefined();
        // The resolver keeps the answers (and forgets them on flushCache), not this function.
        expect(searched).toBe(5);
    });

    test("the resolver keeps a type kind until flushCache; a miss is not kept", async () => {
        const flat = (resources: Record<string, unknown>[]) =>
            createMemoryManager({ packages: [{ name: "hl7.fhir.r4.core", version: "4.0.1", resources }] });
        let core = flat([]);
        await core.init();
        const xver = createXverResolver({
            tables: { "5.0": { "Patient.test": { types: ["string"] } } },
            fhirVersion: "4.0.1",
            targetTypes: xverTargetTypesOf(() => core),
        });
        const url = U("5.0", "Patient.test");
        expect(at(await xver.resolve(url), "Extension.value[x]")).toMatchObject({ max: "0" });
        core = flat([
            {
                resourceType: "StructureDefinition",
                url: "http://hl7.org/fhir/StructureDefinition/string",
                name: "string",
                kind: "primitive-type",
                type: "string",
            },
        ]);
        await core.init();
        await xver.flushCache();
        expect(type(await xver.resolve(url), "Extension.value[x]")).toEqual([{ code: "string" }]);

        // An answer is asked once; a miss every time.
        const asked: string[] = [];
        const counting = createXverResolver({
            tables: { "5.0": { "Patient.a": { types: ["string", "Foo"] }, "Patient.b": { types: ["string", "Foo"] } } },
            fhirVersion: "4.0.1",
            targetTypes: (n) => {
                asked.push(n);
                return n === "string" ? "type" : undefined;
            },
        });
        await counting.resolve(U("5.0", "Patient.a"));
        await counting.resolve(U("5.0", "Patient.b"));
        expect(asked).toEqual(["string", "Foo", "Foo"]);
        await counting.flushCache();
        await counting.resolve(U("5.0", "Patient.a"));
        expect(asked).toEqual(["string", "Foo", "Foo", "string", "Foo"]);
    });

    test("two targets of one Reference that become the same (a rename) are said once", async () => {
        const r = resolver({
            tables: { "5.0": { "Observation.subject": { types: ["Reference(Patient,OldPatient)"] } } },
            types: [{ from: "OldPatient", to: "Patient" }],
        });
        expect(type(await r.resolve(U("5.0", "Observation.subject")), "Extension.value[x]")).toEqual([
            { code: "Reference", targetProfile: ["http://hl7.org/fhir/StructureDefinition/Patient"] },
        ]);
    });

    test("ref: the content of the element it names — a path, or (1.0) a name beside or above", async () => {
        const tables = {
            "4.0": {
                "ClaimResponse.item.adjudication": { elements: ["category", "amount"] },
                "ClaimResponse.item.adjudication.category": { types: ["CodeableConcept"] },
                "ClaimResponse.item.adjudication.amount": { types: ["Quantity"] },
                "ClaimResponse.addItem.adjudication": { ref: "#ClaimResponse.item.adjudication" },
                "Composition.section": { elements: ["title", "section"] },
                "Composition.section.title": { types: ["string"] },
                "Composition.section.section": { ref: "#Composition.section" },
                "Patient.link": { ref: "#Patient.nosuch" },
            },
            "1.0": {
                "Bundle.link": { elements: ["relation"] },
                "Bundle.link.relation": { types: ["string"] },
                "Bundle.entry.link": { ref: "#link" },
                "Conformance.rest.resource.searchParam": { elements: ["name"] },
                "Conformance.rest.resource.searchParam.name": { types: ["string"] },
                "Conformance.rest.searchParam": { ref: "#searchParam" },
            },
        };
        const r = resolver({ tables });
        const add = await r.resolve(U("4.0", "ClaimResponse.addItem.adjudication"));
        expect(add.context).toEqual([{ type: "element", expression: "ClaimResponse.addItem" }]);
        expect(at(add, "Extension.extension:amount.value[x]")).toMatchObject({ type: [{ code: "Quantity" }] });
        expect(at(add, "Extension.extension:category.value[x]")).toMatchObject({ type: [{ code: "CodeableConcept" }] });
        const link = await r.resolve(U("1.0", "Bundle.entry.link"));
        expect(at(link, "Extension.extension:relation.value[x]")).toMatchObject({ type: [{ code: "string" }] });
        // A name of 1.0 not beside nor above: the one element of the resource of that name.
        const sp = await r.resolve(U("1.0", "Conformance.rest.searchParam"));
        expect(at(sp, "Extension.extension:name.value[x]")).toMatchObject({ type: [{ code: "string" }] });
        // An element that holds itself: inside itself only the url is fixed.
        for (const path of ["Composition.section", "Composition.section.section"]) {
            const sd = await r.resolve(U("4.0", path));
            expect(at(sd, "Extension.extension:title.value[x]")).toMatchObject({ type: [{ code: "string" }] });
            expect(at(sd, "Extension.extension:section.url")).toMatchObject({ fixedUri: "section" });
            expect(elements(sd).filter((e) => e.id.startsWith("Extension.extension:section.")).length).toBe(1);
        }
        const e = await caught(r.resolveEntry(U("4.0", "Patient.link")));
        expect(isFcmError(e, "NOT_FOUND")).toBe(true);
        expect((e as Error).message).toContain("refers to #Patient.nosuch");
    });

    test("%5Bx%5D in any case", async () => {
        for (const enc of ["%5Bx%5D", "%5bx%5d", "%5Bx%5d"]) {
            const sd = await resolver().resolve(U("5.0", `Patient.deceased${enc}`));
            expect(at(sd, "Extension")).toMatchObject({ isModifier: true });
        }
    });
});
