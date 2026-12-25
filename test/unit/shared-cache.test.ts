import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, rmSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Canonicals } from "@atomic-ehr/core";
import {
    createCache,
    createCanonicalManager,
    createMemoryManager,
    createXverResolver,
    isFcmError,
    SEARCH_PARAMETERS_KEPT,
    type XverPathTable,
} from "../../src";

// What a manager can compute again is kept in a cache of @atomic-ehr/core — the one given or
// its own (docs/cache.md). Its index and its packages are its state and are not there.

const A = "http://example.org/fhir/StructureDefinition/SharedA";
const sd = (url: string) => ({ resourceType: "StructureDefinition", id: url.split("/").pop(), url, version: "1.0.0" });
const sp = (code: string, base = "Patient") => ({
    resourceType: "SearchParameter",
    id: `shared-${code}`,
    url: `http://example.org/fhir/SearchParameter/shared-${code}`,
    name: code,
    code,
    base: [base],
    type: "string",
    expression: `${base}.${code}`,
});
const caught = (p: Promise<unknown>): Promise<unknown> =>
    p.then(
        () => undefined,
        (e) => e,
    );
const caughtSync = (act: () => unknown): unknown => {
    try {
        act();
        return undefined;
    } catch (e) {
        return e;
    }
};
const U = (v: string, p: string) => `http://hl7.org/fhir/${v}/StructureDefinition/extension-${p}`;

describe("the cache of a manager (Config.cache)", () => {
    const tmpRoot = path.join(process.cwd(), "tmp", "shared-cache-tests");
    let n = 0;
    const dir = () => path.join(tmpRoot, `wd-${++n}`);
    const localPackage = async (name: string, resources: Record<string, unknown>[]): Promise<string> => {
        const folder = path.join(tmpRoot, name);
        await fs.rm(folder, { recursive: true, force: true });
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(path.join(folder, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
        const files = resources.map((r) => ({
            filename: `${String(r.resourceType)}-${String(r.id)}.json`,
            resourceType: r.resourceType,
            id: r.id,
            url: r.url,
            version: r.version,
        }));
        await fs.writeFile(path.join(folder, ".index.json"), JSON.stringify({ "index-version": 1, files }));
        for (const [i, r] of resources.entries()) {
            await fs.writeFile(path.join(folder, (files[i] as { filename: string }).filename), JSON.stringify(r));
        }
        return folder;
    };
    const add = async (
        m: ReturnType<typeof createCanonicalManager>,
        name: string,
        resources: Record<string, unknown>[],
    ) => m.addLocalPackage({ name, version: "1.0.0", path: await localPackage(name, resources) });
    // A manager that counts the resources it reads (a patch runs once for each read).
    const counting = (extra: Partial<Parameters<typeof createCanonicalManager>[0]> = {}) => {
        const count = { reads: 0 };
        const manager = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            skipLocalDependencyInstall: true,
            patches: {
                fhirResource: [
                    () => {
                        count.reads += 1;
                        return undefined;
                    },
                ],
            },
            ...extra,
        });
        return { manager, count };
    };
    const codes = async (m: ReturnType<typeof createCanonicalManager>, type = "Patient") =>
        (await m.getSearchParametersForResource(type)).map((p) => p.code);

    beforeAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(tmpRoot, { recursive: true });
    });
    afterAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    });

    test("something that only looks like a cache is not one: it must have namespace, clear and stats", () => {
        const almost = { namespace() {} } as never;
        expect(
            isFcmError(
                caughtSync(() => createCanonicalManager({ packages: [], workingDir: dir(), cache: almost })),
                "INVALID_CONFIG",
            ),
        ).toBe(true);
        expect(
            isFcmError(
                caughtSync(() =>
                    createXverResolver({ tables: {}, fhirVersion: "4.0.1", targetTypes: () => "type", cache: almost }),
                ),
                "INVALID_CONFIG",
            ),
        ).toBe(true);
    });

    test("what is given must be a cache: anything else is INVALID_CONFIG when the manager is made", () => {
        const wrong = [new Map(), {}, "cache", null] as unknown[];
        for (const cache of wrong) {
            let error: unknown;
            try {
                createCanonicalManager({ packages: [], workingDir: dir(), cache: cache as never });
            } catch (e) {
                error = e;
            }
            expect(isFcmError(error, "INVALID_CONFIG")).toBe(true);
            let xverError: unknown;
            try {
                createXverResolver({
                    tables: {},
                    fhirVersion: "4.0.1",
                    targetTypes: () => "type",
                    cache: cache as never,
                });
            } catch (e) {
                xverError = e;
            }
            expect(isFcmError(xverError, "INVALID_CONFIG")).toBe(true);
        }
    });

    test("a list of search parameters is read once and kept; asked twice at once it is read once", async () => {
        const { manager: m, count } = counting();
        await m.init();
        await add(m, "shared.sp", [sp("name"), sp("birthdate")]);

        count.reads = 0;
        const [first, second] = await Promise.all([codes(m), codes(m)]);
        expect(first).toEqual(["birthdate", "name"]);
        expect(second).toEqual(first);
        expect(count.reads).toBe(2); // two SearchParameter resources, read once

        expect(await codes(m)).toEqual(first);
        expect(count.reads).toBe(2);
        // Another resource type is another question.
        expect(await codes(m, "Observation")).toEqual([]);
        expect(count.reads).toBe(4);
        await m.destroy();
    });

    test("when the index changes the lists are forgotten: the next question is answered by the new index", async () => {
        const { manager: m, count } = counting();
        await m.init();
        await add(m, "shared.one", [sp("name")]);
        expect(await codes(m)).toEqual(["name"]);

        await add(m, "shared.two", [sp("gender")]);
        count.reads = 0;
        expect(await codes(m)).toEqual(["gender", "name"]);
        expect(count.reads).toBe(2);
        await m.destroy();
    });

    test("a list is of one index: a package replaced while it is read does not mix into it, and is not kept", async () => {
        const folder = await localPackage("shared.swap", [sp("old1"), sp("old2")]);
        let again: Promise<unknown> | undefined;
        let armed = false;
        const m: ReturnType<typeof createCanonicalManager> = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            skipLocalDependencyInstall: true,
            patches: {
                fhirResource: [
                    () => {
                        // While the first resource of the list is read, the package is added
                        // again from its folder — which now holds other files.
                        if (armed) {
                            armed = false;
                            again = m.addLocalPackage({ name: "shared.swap", version: "1.0.0", path: folder });
                        }
                        return undefined;
                    },
                ],
            },
        });
        await m.init();
        await m.addLocalPackage({ name: "shared.swap", version: "1.0.0", path: folder });
        await localPackage("shared.swap", [sp("new1"), sp("new2")]);

        armed = true;
        expect(await codes(m)).toEqual(["old1", "old2"]);
        await again;
        expect(await codes(m)).toEqual(["new1", "new2"]);
        await m.destroy();
    });

    test("a list whose files a flush removed while it was read is read again from the new index", async () => {
        const folder = await localPackage("shared.flushed", [sp("a"), sp("b"), sp("c")]);
        const workingDir = dir();
        let again: Promise<unknown> | undefined;
        let armed = false;
        const m: ReturnType<typeof createCanonicalManager> = createCanonicalManager({
            packages: [],
            workingDir,
            skipLocalDependencyInstall: true,
            patches: {
                fhirResource: [
                    () => {
                        // While the first resource of the list is read: the installed files
                        // go (what a flush does first), and the flush and a new init are asked.
                        if (armed) {
                            armed = false;
                            for (const name of readdirSync(workingDir)) {
                                if (/^[0-9a-f]{64}$/.test(name)) {
                                    rmSync(path.join(workingDir, name), { recursive: true, force: true });
                                }
                            }
                            again = Promise.all([m.flushCache(), m.init()]);
                        }
                        return undefined;
                    },
                ],
            },
        });
        await m.init();
        await m.addLocalPackage({ name: "shared.flushed", version: "1.0.0", path: folder });

        armed = true;
        expect(await codes(m)).toEqual(["a", "b", "c"]);
        await again;
        expect(await codes(m)).toEqual(["a", "b", "c"]);
        await m.destroy();
    });

    test("search and resolve are of one index: a package replaced while they are asked does not mix into the answer", async () => {
        const m = createCanonicalManager({ packages: [], workingDir: dir(), skipLocalDependencyInstall: true });
        await m.init();
        await add(m, "shared.search", [sp("old1"), sp("old2")]);
        const folder = await localPackage("shared.search", [sp("new1"), sp("new2")]);
        const ids = (resources: { id?: string }[]) => resources.map((r) => r.id).sort();

        // Asked, and the package is added again before the answer: the entries were of the
        // index that was, and so are the resources.
        const searched = m.search({});
        const resolved = m.resolve(sp("old1").url);
        await m.addLocalPackage({ name: "shared.search", version: "1.0.0", path: folder });
        expect(ids(await searched)).toEqual(["shared-old1", "shared-old2"]);
        expect((await resolved).id).toBe("shared-old1");

        expect(ids(await m.search({}))).toEqual(["shared-new1", "shared-new2"]);
        expect((await m.resolve(sp("new1").url)).id).toBe("shared-new1");
        await m.destroy();
    });

    test("search and resolve whose files a flush removed while they were asked are answered by the new index", async () => {
        const workingDir = dir();
        const m = createCanonicalManager({ packages: [], workingDir, skipLocalDependencyInstall: true });
        await m.init();
        await add(m, "shared.gone", [sp("a"), sp("b")]);
        // What a flush does first: the installed files go. Then the flush and a new init.
        const flushed = () => {
            for (const name of readdirSync(workingDir)) {
                if (/^[0-9a-f]{64}$/.test(name)) rmSync(path.join(workingDir, name), { recursive: true, force: true });
            }
            return Promise.all([m.flushCache(), m.init()]);
        };

        const searched = m.search({});
        await flushed();
        expect((await searched).map((r) => r.id).sort()).toEqual(["shared-a", "shared-b"]);

        const resolved = m.resolve(sp("a").url);
        await flushed();
        expect((await resolved).id).toBe("shared-a");
        await m.destroy();
    });

    test("a choice that compares its candidates is made again when a flush removed their files while it was made", async () => {
        const workingDir = dir();
        const m = createCanonicalManager({
            packages: [],
            workingDir,
            skipLocalDependencyInstall: true,
            choice: { several: "errorIfDifferent" },
        });
        await m.init();
        // The same definition in two packages: to say they are the same, the choice reads both.
        await add(m, "shared.same1", [sd(A)]);
        await add(m, "shared.same2", [sd(A)]);
        const flushed = () => {
            for (const name of readdirSync(workingDir)) {
                if (/^[0-9a-f]{64}$/.test(name)) rmSync(path.join(workingDir, name), { recursive: true, force: true });
            }
            return Promise.all([m.flushCache(), m.init()]);
        };

        const entry = m.resolveEntry(A);
        await flushed();
        expect((await entry).url).toBe(A);

        const resolved = m.resolve(A);
        await flushed();
        expect((await resolved).id).toBe("SharedA");
        await m.destroy();
    });

    test("two managers over one cache: each has its own lists, and a change of one forgets only its own", async () => {
        const cache = createCache();
        const one = counting({ cache });
        const two = counting({ cache });
        await one.manager.init();
        await two.manager.init();
        await add(one.manager, "shared.left", [sp("name")]);
        await add(two.manager, "shared.right", [sp("gender")]);

        expect(await codes(one.manager)).toEqual(["name"]);
        expect(await codes(two.manager)).toEqual(["gender"]);
        const stats = () => cache.stats().find((s) => s.name === "fcm.searchParameters");
        expect(stats()?.size).toBe(2);

        // The first changes: its list goes, the second's stays and is not read again.
        await add(one.manager, "shared.left.more", [sp("birthdate")]);
        expect(stats()?.size).toBe(1);
        two.count.reads = 0;
        expect(await codes(two.manager)).toEqual(["gender"]);
        expect(two.count.reads).toBe(0);
        expect(await codes(one.manager)).toEqual(["birthdate", "name"]);

        await one.manager.destroy();
        expect(stats()?.size).toBe(1);
        await two.manager.destroy();
        expect(stats()?.size).toBe(0);
    });

    test("the index and the packages are not in the cache: clearing it changes no answer and no revision", async () => {
        const cache = createCache();
        const { manager: m, count } = counting({ cache });
        await m.init();
        await add(m, "shared.state", [sd(A), sp("name")]);
        expect(await codes(m)).toEqual(["name"]);
        const revision = m.revision();

        await cache.clear();
        expect((await m.resolveEntry(A)).package).toEqual({ name: "shared.state", version: "1.0.0" });
        expect(await m.packages()).toEqual([{ name: "shared.state", version: "1.0.0" }]);
        expect(m.revision()).toBe(revision);
        // What was computed is computed again.
        count.reads = 0;
        expect(await codes(m)).toEqual(["name"]);
        expect(count.reads).toBe(1);
        // Only what can be computed again was ever there.
        expect(cache.stats().map((s) => s.name)).toEqual(["fcm.searchParameters"]);
        await m.destroy();
    });

    test("the namespace has a size, a constant of the package", () => {
        expect(SEARCH_PARAMETERS_KEPT).toBe(1000);
        const cache = createCache();
        createCanonicalManager({ packages: [], workingDir: dir(), cache });
        // Taken again with the same size it is the same namespace; with another it is an error.
        expect(() => cache.namespace("fcm.searchParameters", { max: SEARCH_PARAMETERS_KEPT })).not.toThrow();
        expect(() => cache.namespace("fcm.searchParameters", { max: SEARCH_PARAMETERS_KEPT + 1 })).toThrow(
            "other options",
        );
    });

    test("reading the packages again: flushCache and init asked together are one change for who asks", async () => {
        const m = createCanonicalManager({ packages: [], workingDir: dir(), skipLocalDependencyInstall: true });
        await m.init();
        await add(m, "shared.again", [sd(A)]);
        const before = m.revision();

        const flushing = m.flushCache();
        const building = m.init();
        // Asked in between: it waits for both and is answered by the index built again.
        const asked = m.resolveEntry(A);
        await Promise.all([flushing, building]);
        expect((await asked).url).toBe(A);
        expect(m.revision()).toBeGreaterThan(before);
        await m.destroy();
    });
});

describe("the cache of the cross-version resolver (XverResolverConfig.cache)", () => {
    const table = (type: string): XverPathTable => ({ "Patient.test": { types: [type] } });
    const typeOf = async (r: ReturnType<typeof createXverResolver>) =>
        ((await r.resolve(U("5.0", "Patient.test"))) as Record<string, any>).differential.element.find(
            (e: Record<string, unknown>) => e.id === "Extension.value[x]",
        )?.type;

    test("two resolvers over one cache: each builds from its own tables, and flushCache forgets only its own", async () => {
        const cache = createCache();
        const asked = { one: 0, two: 0 };
        const one = createXverResolver({
            tables: { "5.0": table("string") },
            fhirVersion: "4.0.1",
            targetTypes: () => {
                asked.one += 1;
                return "type";
            },
            cache,
        });
        const two = createXverResolver({
            tables: { "5.0": table("code") },
            fhirVersion: "4.0.1",
            targetTypes: () => {
                asked.two += 1;
                return "type";
            },
            cache,
        });
        expect(await typeOf(one)).toEqual([{ code: "string" }]);
        expect(await typeOf(two)).toEqual([{ code: "code" }]);
        expect(asked).toEqual({ one: 1, two: 1 });

        const sizes = () => Object.fromEntries(cache.stats().map((s) => [s.name, s.size]));
        const each = { "fcm.xver.tables": 2, "fcm.xver.targetTypes": 2, "fcm.xver.definitions": 2 };
        expect(sizes()).toEqual(each);

        await one.flushCache();
        // What the second read, asked and built is all still there.
        expect(sizes()).toEqual({ "fcm.xver.tables": 1, "fcm.xver.targetTypes": 1, "fcm.xver.definitions": 1 });
        expect(one.revision()).toBe(1);
        expect(two.revision()).toBe(0);
        expect(await typeOf(two)).toEqual([{ code: "code" }]);
        expect(asked.two).toBe(1); // still kept
        expect(await typeOf(one)).toEqual([{ code: "string" }]);
        expect(asked.one).toBe(2); // built again
        expect(
            cache
                .stats()
                .map((s) => s.name)
                .sort(),
        ).toEqual(["fcm.xver.definitions", "fcm.xver.tables", "fcm.xver.targetTypes"]);
    });

    test("a resolver that is destroyed leaves nothing of its own in a cache it shares", async () => {
        const cache = createCache();
        const make = (type: string) =>
            createXverResolver({
                tables: { "5.0": table(type) },
                fhirVersion: "4.0.1",
                targetTypes: () => "type",
                cache,
            });
        const one = make("string");
        const two = make("code");
        await typeOf(one);
        await typeOf(two);
        const sizes = () => Object.fromEntries(cache.stats().map((s) => [s.name, s.size]));
        expect(sizes()).toEqual({ "fcm.xver.tables": 2, "fcm.xver.targetTypes": 2, "fcm.xver.definitions": 2 });

        const before = one.revision();
        await one.destroy();
        expect(sizes()).toEqual({ "fcm.xver.tables": 1, "fcm.xver.targetTypes": 1, "fcm.xver.definitions": 1 });
        expect(one.revision()).toBeGreaterThan(before);
        // Asked again it reads and builds again; the other one was not touched.
        expect(await typeOf(one)).toEqual([{ code: "string" }]);
        expect(await typeOf(two)).toEqual([{ code: "code" }]);
    });

    test("that a version has no table is an answer and is kept until flushCache; a definition asked twice at once is built once", async () => {
        const folder = path.join(process.cwd(), "tmp", "shared-cache-xver");
        await fs.rm(folder, { recursive: true, force: true });
        await fs.mkdir(folder, { recursive: true });
        let asked = 0;
        const r = createXverResolver({
            tables: folder,
            fhirVersion: "4.0.1",
            targetTypes: () => {
                asked += 1;
                return "type";
            },
        });
        try {
            const url = U("5.0", "Patient.test");
            expect(isFcmError(await caught(r.resolveEntry(url)), "NOT_FOUND")).toBe(true);
            await fs.writeFile(path.join(folder, "xver-paths-5.0.json"), JSON.stringify(table("string")));
            expect(isFcmError(await caught(r.resolveEntry(url)), "NOT_FOUND")).toBe(true);
            await r.flushCache();
            const both = await Promise.all([r.resolve(url), r.resolve(url)]);
            expect(both[0]).toEqual(both[1]);
            expect(asked).toBe(1);
        } finally {
            await fs.rm(folder, { recursive: true, force: true });
        }
    });
});

describe("a manager is the canonicals port of @atomic-ehr/core", () => {
    test("every manager of this package is given where the port is asked for", async () => {
        const memory = createMemoryManager({
            packages: [{ name: "shared.mem", version: "1.0.0", resources: [sd(A)] }],
        });
        await memory.init();
        const ports: Canonicals[] = [
            memory,
            createCanonicalManager({ packages: [], workingDir: path.join(process.cwd(), "tmp", "shared-cache-port") }),
            createXverResolver({ tables: {}, fhirVersion: "4.0.1", targetTypes: () => "type" }),
        ];
        const fcm = ports[0] as Canonicals;
        const entry = await fcm.resolveEntry(A);
        expect(entry.package).toEqual({ name: "shared.mem", version: "1.0.0" });
        expect(((await fcm.read(entry)) as { url?: string }).url).toBe(A);
        expect(fcm.revision?.()).toBe(0);
    });
});
