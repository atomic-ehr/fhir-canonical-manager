import { describe, expect, test } from "bun:test";
import { createMemoryManager, FcmError, isFcmError, isNotFound } from "../../src";

const caught = async (p: Promise<unknown>): Promise<unknown> => {
    try {
        await p;
    } catch (e) {
        return e;
    }
    throw new Error("expected a rejection");
};

const P = "http://example.org/StructureDefinition/P";
const B = "http://example.org/StructureDefinition/B";
const sd = (url: string, version: string, extra: Record<string, unknown> = {}) => ({
    resourceType: "StructureDefinition",
    id: url.split("/").pop(),
    url,
    version,
    kind: "resource",
    type: "Patient",
    ...extra,
});

const manager = () =>
    createMemoryManager({
        packages: [
            { name: "base.ig", version: "1.0.0", resources: [sd(B, "1.0.0")] },
            { name: "base.ig", version: "2.0.0", resources: [sd(B, "2.0.0")] },
            {
                name: "my.ig",
                version: "1.0.0",
                dependencies: { "base.ig": "1.0.0" },
                resources: [
                    sd(P, "1.0.0", { baseDefinition: B }),
                    {
                        resourceType: "SearchParameter",
                        id: "p-name",
                        url: "http://example.org/SearchParameter/p-name",
                        code: "name",
                        base: ["Patient"],
                    },
                ],
            },
        ],
    });

describe("createMemoryManager: a canonical manager over resources in memory", () => {
    test("resolve gives the resource; resolveEntry says which package it is from", async () => {
        const m = manager();
        await m.init();
        expect((await m.resolve(P)).baseDefinition).toBe(B);
        const entry = await m.resolveEntry(P);
        expect(entry.package).toEqual({ name: "my.ig", version: "1.0.0" });
        expect(entry.url).toBe(P);
        expect(entry.version).toBe("1.0.0");
    });

    test("as the disk manager chooses: version and package filter; sourceContext puts its own package first", async () => {
        const m = manager();
        expect((await m.resolve(B)).version).toBe("1.0.0");
        expect((await m.resolve(B, { version: "2.0.0" })).version).toBe("2.0.0");
        expect(
            (await m.resolveEntry(B, { sourceContext: { package: { name: "base.ig", version: "2.0.0" } } })).version,
        ).toBe("2.0.0");
        // A context package that does not hold the url changes nothing — dependencies are not followed.
        expect(
            (await m.resolveEntry(B, { sourceContext: { package: { name: "my.ig", version: "1.0.0" } } })).version,
        ).toBe("1.0.0");
    });

    test("not found: NOT_FOUND; known but filtered out: NO_MATCH — the codes and messages of the disk manager", async () => {
        const m = manager();
        const none = await caught(m.resolve("http://nowhere.test/X"));
        expect(isFcmError(none, "NOT_FOUND")).toBe(true);
        expect((none as Error).message).toBe("Cannot resolve canonical URL: http://nowhere.test/X");
        const filtered = await caught(m.resolveEntry(B, { version: "9.9.9" }));
        expect(isFcmError(filtered, "NO_MATCH")).toBe(true);
        expect(isNotFound(filtered)).toBe(true);
    });

    test("every entry is its own: resources that share an id, or lack one, are not mixed up", async () => {
        const vs = (url: string, extra: Record<string, unknown> = {}) => ({ resourceType: "ValueSet", url, ...extra });
        const m = createMemoryManager({
            packages: [
                {
                    name: "vs.ig",
                    version: "1.0.0",
                    resources: [
                        vs("urn:a"),
                        vs("urn:b", { id: "0" }),
                        vs("urn:c", { id: "vs", version: "1" }),
                        vs("urn:c", { id: "vs", version: "2" }),
                    ],
                },
            ],
        });
        expect(((await m.resolve("urn:a")) as { url: string }).url).toBe("urn:a");
        expect(((await m.resolve("urn:b")) as { url: string }).url).toBe("urn:b");
        expect(((await m.resolve("urn:c", { version: "1" })) as { version: string }).version).toBe("1");
        expect(((await m.resolve("urn:c", { version: "2" })) as { version: string }).version).toBe("2");
        const entry = await m.resolveEntry("urn:c", { version: "1" });
        expect(((await m.read(entry)) as { version: string }).version).toBe("1");
        const ids = (await m.searchEntries({})).map((e) => e.id);
        expect(new Set(ids).size).toBe(ids.length);
    });

    test("read gives a copy: changing it does not change the manager", async () => {
        const m = manager();
        const first = await m.resolve(P);
        first.version = "changed";
        expect((await m.resolve(P)).version).toBe("1.0.0");
        expect(isFcmError(await caught(m.read({ id: "nope", resourceType: "X" })), "INVALID_REFERENCE")).toBe(true);
    });

    test("searchEntries, search, smartSearch and search parameters", async () => {
        const m = manager();
        expect((await m.searchEntries({ url: B })).map((e) => e.version)).toEqual(["1.0.0", "2.0.0"]);
        expect((await m.searchEntries({ package: { name: "base.ig", version: "2.0.0" } })).length).toBe(1);
        expect((await m.search({ kind: "resource", type: "Patient" })).length).toBe(3);
        expect((await m.smartSearch(["P"], { resourceType: "StructureDefinition" })).map((e) => e.url)).toContain(P);
        expect((await m.getSearchParametersForResource("Patient")).map((p) => p.code)).toEqual(["name"]);
    });

    test("packages and packageJson; a package it does not have: PACKAGE_NOT_FOUND", async () => {
        const m = manager();
        expect(await m.packages()).toEqual([
            { name: "base.ig", version: "1.0.0" },
            { name: "base.ig", version: "2.0.0" },
            { name: "my.ig", version: "1.0.0" },
        ]);
        expect((await m.packageJson("my.ig")).dependencies).toEqual({ "base.ig": "1.0.0" });
        expect(isFcmError(await caught(m.packageJson("none")), "PACKAGE_NOT_FOUND")).toBe(true);
        expect(m.report()).toEqual([]);
    });

    test("installing is not supported: NOT_SUPPORTED", async () => {
        const m = manager();
        for (const call of [
            m.addPackages("x@1.0.0"),
            m.addTgzPackage({ archivePath: "x.tgz" }),
            m.addLocalPackage({ name: "x", version: "1", path: "x" }),
        ]) {
            expect(isFcmError(await caught(call), "NOT_SUPPORTED")).toBe(true);
        }
    });

    test("a resource without resourceType: INVALID_CONFIG at creation", () => {
        let error: unknown;
        try {
            createMemoryManager({ packages: [{ name: "bad", version: "1", resources: [{ url: "x" }] }] });
        } catch (e) {
            error = e;
        }
        expect(error).toBeInstanceOf(FcmError);
        expect((error as FcmError).code).toBe("INVALID_CONFIG");
    });
});
