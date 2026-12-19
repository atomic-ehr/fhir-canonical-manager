import { describe, expect, test } from "bun:test";
import * as afs from "node:fs/promises";
import * as os from "node:os";
import * as Path from "node:path";
import {
    chainManagers,
    createMemoryManager,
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
        expect(isFcmError(await caught(r.resolveEntry(url, { package: "other" })), "NOT_FOUND")).toBe(true);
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
        expect(type(await r.resolve(U("5.0", "Observation.focus")), "Extension.value[x]")).toEqual([
            { code: "Reference", targetProfile: ["http://hl7.org/fhir/StructureDefinition/Resource"] },
            { code: "Reference", targetProfile: ["http://hl7.org/fhir/StructureDefinition/Observation"] },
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
