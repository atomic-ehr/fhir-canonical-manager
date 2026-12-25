import { describe, expect, test } from "bun:test";
import {
    createCanonicalManager,
    createMemoryManager,
    FcmError,
    isFcmError,
    isNotFound,
    MEMORY_PACKAGE,
    withMemoryResources,
} from "../../src";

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

// A table written out (`new Set(["a", "b"])`) is a constant; a collection made empty is one that grows.
test("nothing is kept by the module: no counter and no collection that grows at the top of a source file", async () => {
    const { Glob } = await import("bun");
    const found: string[] = [];
    for await (const file of new Glob("src/**/*.ts").scan(".")) {
        const text = await Bun.file(file).text();
        for (const [n, line] of text.split("\n").entries()) {
            if (/^(let|var) /.test(line) || /^const \w+ = new (Map|Set|WeakMap|WeakSet)(<.*>)?\(\)/.test(line)) {
                found.push(`${file}:${n + 1}: ${line.trim()}`);
            }
        }
    }
    expect(found).toEqual([]);
});

test("two managers in memory name their entries apart, each by an id of its own", async () => {
    const A = "http://example.org/fhir/StructureDefinition/Apart";
    const sdA = { resourceType: "StructureDefinition", id: "apart", url: A };
    const one = createMemoryManager([sdA]);
    const two = createMemoryManager([sdA]);
    await one.init();
    await two.init();
    const first = await one.resolveEntry(A);
    const second = await two.resolveEntry(A);
    expect(first.id).not.toBe(second.id);
    expect(first.id.startsWith("memory-")).toBe(true);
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

    test("as the disk manager chooses: version and package filter; own package, then its dependencies, then the newest", async () => {
        const m = manager();
        // No context: the most recent version of the resource among everything held.
        expect((await m.resolve(B)).version).toBe("2.0.0");
        expect((await m.resolve(B, { version: "2.0.0" })).version).toBe("2.0.0");
        expect(
            (await m.resolveEntry(B, { sourceContext: { package: { name: "base.ig", version: "2.0.0" } } })).version,
        ).toBe("2.0.0");
        // A context package that does not hold the url: what it depends on answers (base.ig 1.0.0),
        // not the newest that is held.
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

    test("a resource read is the resource that was given: its own id, or none", async () => {
        const m = createMemoryManager({
            packages: [
                {
                    name: "ids.ig",
                    version: "1.0.0",
                    resources: [
                        { resourceType: "StructureDefinition", id: "same", url: "urn:one" },
                        { resourceType: "StructureDefinition", id: "same", url: "urn:two" },
                        { resourceType: "StructureDefinition", url: "urn:none" },
                    ],
                },
            ],
        });
        const one = await m.resolveEntry("urn:one");
        const two = await m.resolveEntry("urn:two");
        // Two resources may share an id; the entries that read them do not.
        expect(one.id).not.toBe(two.id);
        expect([(await m.read(one)).id, (await m.read(two)).id]).toEqual(["same", "same"]);
        expect((await m.read(one)).id).not.toBe(one.id);
        expect("id" in (await m.resolve("urn:none"))).toBe(false);
        expect((await m.search({ url: "urn:two" })).map((r) => r.id)).toEqual(["same"]);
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

describe("resources given without a package", () => {
    const Q = "http://example.org/StructureDefinition/Q";

    test("a list: one package #memory@0, found by url", async () => {
        const m = createMemoryManager([sd(Q, "1.0.0")]);
        const entry = await m.resolveEntry(Q);
        expect(entry.package).toEqual(MEMORY_PACKAGE);
        expect((await m.resolve(Q)).url).toBe(Q);
        expect(await m.packages()).toEqual([MEMORY_PACKAGE]);
    });

    test("a Map keyed by url: a resource without url takes its key; another url is an error", async () => {
        const { url: _drop, ...noUrl } = sd(Q, "1.0.0");
        const m = createMemoryManager(new Map([[Q, noUrl]]));
        expect((await m.resolve(Q)).url).toBe(Q);
        const error = await caught(Promise.resolve().then(() => createMemoryManager(new Map([[P, sd(Q, "1.0.0")]]))));
        expect(isFcmError(error, "INVALID_CONFIG")).toBe(true);
    });
});

describe("withMemoryResources: resources in memory, looked in first, then the manager", () => {
    const Q = "http://example.org/StructureDefinition/Q";
    const own = async () => {
        const m = withMemoryResources(manager(), [sd(P, "9.0.0"), sd(Q, "1.0.0")]);
        await m.init();
        return m;
    };

    test("a url the resources have is answered from them; others from the manager", async () => {
        const m = await own();
        expect((await m.resolveEntry(P)).package).toEqual(MEMORY_PACKAGE);
        expect((await m.resolve(P)).version).toBe("9.0.0");
        expect((await m.resolveEntry(B)).package).toEqual({ name: "base.ig", version: "2.0.0" });
        expect(isNotFound(await caught(m.resolveEntry("http://example.org/none")))).toBe(true);
    });

    test("a question that names another package goes to that package only", async () => {
        const m = await own();
        expect((await m.resolveEntry(P, { package: "my.ig" })).package).toEqual({ name: "my.ig", version: "1.0.0" });
        expect((await m.resolve(P, { package: "my.ig" })).version).toBe("1.0.0");
        expect(isNotFound(await caught(m.resolveEntry(B, { package: MEMORY_PACKAGE.name })))).toBe(true);
    });

    test("a version the resources do not have falls through to the manager", async () => {
        const m = await own();
        expect((await m.resolveEntry(P, { version: "1.0.0" })).package).toEqual({ name: "my.ig", version: "1.0.0" });
        const error = await caught(m.resolveEntry(Q, { version: "2.0.0" }));
        expect(isFcmError(error, "NOT_FOUND")).toBe(true);
    });

    test("read, search, packages and packageJson see both", async () => {
        const m = await own();
        const p = await m.resolveEntry(P);
        expect((await m.read(p)).version).toBe("9.0.0");
        const b = await m.resolveEntry(B);
        expect((await m.read(b)).version).toBe("2.0.0");
        const all = await m.searchEntries({ url: P });
        expect(all.map((e) => e.package?.name)).toEqual([MEMORY_PACKAGE.name, "my.ig"]);
        expect((await m.searchEntries({ url: P, package: MEMORY_PACKAGE })).length).toBe(1);
        expect((await m.searchEntries({ url: P, package: { name: "my.ig", version: "1.0.0" } })).length).toBe(1);
        expect((await m.packages()).map((x) => x.name)).toEqual([MEMORY_PACKAGE.name, "base.ig", "base.ig", "my.ig"]);
        expect((await m.packageJson(MEMORY_PACKAGE.name)).name).toBe(MEMORY_PACKAGE.name);
        expect((await m.packageJson("my.ig")).dependencies).toEqual({ "base.ig": "1.0.0" });
        expect((await m.getSearchParametersForResource("Patient")).map((s) => s.code)).toEqual(["name"]);
    });

    test("an error of the manager that is not a miss is thrown, not hidden", async () => {
        const broken = {
            ...manager(),
            resolveEntry: async () => {
                throw new FcmError("READ_FAILED", "disk");
            },
        };
        const m = withMemoryResources(broken, [sd(Q, "1.0.0")]);
        await m.init();
        expect(isFcmError(await caught(m.resolveEntry(P)), "READ_FAILED")).toBe(true);
        expect((await m.resolveEntry(Q)).package).toEqual(MEMORY_PACKAGE);
    });
});

describe("withMemoryResources: ids and readiness", () => {
    test("two memory layers over one another keep their own resources (ids of their own)", async () => {
        const plain = (url: string) => ({ resourceType: "StructureDefinition", url });
        const m = withMemoryResources(createMemoryManager([plain("urn:a")]), [plain("urn:b")]);
        await m.init();
        expect((await m.resolve("urn:a")).url).toBe("urn:a");
        expect((await m.resolve("urn:b")).url).toBe("urn:b");
        expect((await m.search({})).map((r) => r.url).sort()).toEqual(["urn:a", "urn:b"]);
        const ids = (await m.searchEntries({})).map((e) => e.id);
        expect(new Set(ids).size).toBe(2);
    });

    test("before init nothing is answered, a hit as a miss: NOT_INITIALIZED", async () => {
        const m = withMemoryResources(manager(), [sd(P, "9.0.0")]);
        expect(isFcmError(await caught(m.resolveEntry(P)), "NOT_INITIALIZED")).toBe(true);
        expect(isFcmError(await caught(m.resolveEntry(B)), "NOT_INITIALIZED")).toBe(true);
        expect(isFcmError(await caught(m.searchEntries({})), "NOT_INITIALIZED")).toBe(true);
        await m.init();
        expect((await m.resolve(P)).version).toBe("9.0.0");
    });

    test("packageJson of the memory package is not answered before init either", async () => {
        const m = withMemoryResources(manager(), [sd(P, "9.0.0")]);
        expect(isFcmError(await caught(m.packageJson("#memory")), "NOT_INITIALIZED")).toBe(true);
        await m.init();
        expect((await m.packageJson("#memory")).name).toBe("#memory");
    });

    test("destroy and flushCache tear the layer down too: a hit is NOT_INITIALIZED until init", async () => {
        for (const tearDown of ["destroy", "flushCache"] as const) {
            const m = withMemoryResources(manager(), [sd(P, "9.0.0")]);
            await m.init();
            expect((await m.resolve(P)).version).toBe("9.0.0");
            await m[tearDown]();
            expect(isFcmError(await caught(m.resolve(P)), "NOT_INITIALIZED")).toBe(true);
            await m.init();
            expect((await m.resolve(P)).version).toBe("9.0.0");
        }
    });
});

describe("createCanonicalManager({ resources }): the disk manager with resources in memory", () => {
    test("the resources choose by the settings of the manager (choice)", async () => {
        const fs = await import("node:fs/promises");
        const dir = "tmp/memory-resources-choice-test";
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
        try {
            const resources = [sd(P, "1.0.0", { id: "p1" }), sd(P, "2.0.0", { id: "p2" })];
            const lenient = createCanonicalManager({ packages: [], workingDir: dir, resources });
            await lenient.init();
            expect((await lenient.resolveEntry(P)).version).toBe("2.0.0");
            const strict = createCanonicalManager({
                packages: [],
                workingDir: dir,
                resources,
                choice: { several: "error" },
            });
            await strict.init();
            expect(isFcmError(await caught(strict.resolveEntry(P)), "AMBIGUOUS")).toBe(true);
            expect((await strict.resolveEntry(P, { version: "1.0.0" })).version).toBe("1.0.0");
        } finally {
            await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
        }
    });

    test("the resources are found first, after init, with no package installed", async () => {
        const fs = await import("node:fs/promises");
        const dir = "tmp/memory-resources-test";
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
        try {
            const m = createCanonicalManager({ packages: [], workingDir: dir, resources: [sd(P, "3.0.0")] });
            await m.init();
            const entry = await m.resolveEntry(P);
            expect(entry.package).toEqual(MEMORY_PACKAGE);
            expect((await m.resolve(P)).version).toBe("3.0.0");
            expect(isNotFound(await caught(m.resolveEntry(B)))).toBe(true);
        } finally {
            await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
        }
    });
});
