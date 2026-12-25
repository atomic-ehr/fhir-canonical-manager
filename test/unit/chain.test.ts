import { describe, expect, test } from "bun:test";
import {
    chainManagers,
    createCanonicalManager,
    createMemoryManager,
    createResolver,
    FcmError,
    isFcmError,
    isNotFound,
} from "../../src";

const caught = async (p: Promise<unknown>): Promise<unknown> => {
    try {
        await p;
    } catch (e) {
        return e;
    }
    throw new Error("expected a rejection");
};

const sd = (url: string, version: string) => ({
    resourceType: "StructureDefinition",
    id: url.split("/").pop(),
    url,
    version,
    kind: "resource",
    type: "Patient",
});
const A = "http://example.org/StructureDefinition/A";
const B = "http://example.org/StructureDefinition/B";
const X = "http://example.org/StructureDefinition/X";

// A resolver of one url, counting the questions it is asked.
const oneUrl = (url: string, version: string) => {
    const asked: string[] = [];
    const resolver = createResolver({
        resolveEntry: async (u) => {
            asked.push(u);
            if (u !== url) throw new FcmError("NOT_FOUND", `Cannot resolve canonical URL: ${u}`);
            return { id: `own/${u}`, resourceType: "StructureDefinition", indexVersion: 1, url: u, version };
        },
        read: async (ref) => {
            if (ref.id !== `own/${url}`) throw new FcmError("INVALID_REFERENCE", `Invalid reference ID: ${ref.id}`);
            return { ...sd(url, version), id: ref.id };
        },
        searchEntries: async () => [
            { id: `own/${url}`, resourceType: "StructureDefinition", indexVersion: 1, url, version },
        ],
    });
    return { resolver, asked };
};

describe("chainManagers: managers asked in order", () => {
    test("the first that has the url answers; a miss goes on; all miss is NOT_FOUND", async () => {
        const first = createMemoryManager([sd(A, "1.0.0")]);
        const own = oneUrl(B, "2.0.0");
        const chain = chainManagers(first, own.resolver);
        await chain.init();
        expect((await chain.resolve(A)).version).toBe("1.0.0");
        expect((await chain.resolve(B)).version).toBe("2.0.0");
        expect(own.asked).toEqual([B]);
        expect(isNotFound(await caught(chain.resolveEntry(X)))).toBe(true);
    });

    test("an error that is not a miss is thrown, and the next manager is not asked", async () => {
        const broken = createResolver({
            resolveEntry: async () => {
                throw new FcmError("READ_FAILED", "disk is gone");
            },
            read: async () => ({ resourceType: "StructureDefinition", id: "x" }),
        });
        const after = oneUrl(A, "1.0.0");
        const chain = chainManagers(broken, after.resolver);
        await chain.init();
        expect(isFcmError(await caught(chain.resolveEntry(A)), "READ_FAILED")).toBe(true);
        expect(after.asked).toEqual([]);
    });

    test("a resource is read from the manager that gave its id", async () => {
        const memory = createMemoryManager([sd(A, "1.0.0")]);
        const own = oneUrl(B, "2.0.0");
        const chain = chainManagers(memory, own.resolver);
        await chain.init();
        const b = await chain.resolveEntry(B);
        expect((await chain.read(b)).version).toBe("2.0.0");
        const a = await chain.resolveEntry(A);
        expect((await chain.read(a)).version).toBe("1.0.0");
        expect(isFcmError(await caught(chain.read({ id: "nobody", resourceType: "X" })), "INVALID_REFERENCE")).toBe(
            true,
        );
    });

    test("searches see every manager, in order", async () => {
        const chain = chainManagers(createMemoryManager([sd(A, "1.0.0")]), oneUrl(B, "2.0.0").resolver);
        await chain.init();
        expect((await chain.searchEntries({})).map((e) => e.url)).toEqual([A, B]);
        expect((await chain.search({})).map((r) => r.version)).toEqual(["1.0.0", "2.0.0"]);
    });

    test("nothing is answered before init, nor after destroy", async () => {
        const chain = chainManagers(createMemoryManager([sd(A, "1.0.0")]));
        expect(isFcmError(await caught(chain.resolveEntry(A)), "NOT_INITIALIZED")).toBe(true);
        await chain.init();
        expect((await chain.resolve(A)).version).toBe("1.0.0");
        await chain.destroy();
        expect(isFcmError(await caught(chain.resolveEntry(A)), "NOT_INITIALIZED")).toBe(true);
    });

    test("installing goes to the first manager that installs; none — NOT_SUPPORTED", async () => {
        const chain = chainManagers(createMemoryManager([]), oneUrl(A, "1.0.0").resolver);
        await chain.init();
        expect(isFcmError(await caught(chain.addPackages("x@1.0.0")), "NOT_SUPPORTED")).toBe(true);
    });

    test("a chain of nothing is a configuration error", () => {
        expect(() => chainManagers()).toThrow();
    });
});

describe("chainManagers: reference ids and order (review)", () => {
    // Two resolvers that give the same reference id for different resources.
    const sameId = (url: string) =>
        createResolver({
            resolveEntry: async (u) => {
                if (u !== url) throw new FcmError("NOT_FOUND", `Cannot resolve canonical URL: ${u}`);
                return { id: "same", resourceType: "StructureDefinition", indexVersion: 1, url, version: "1.0.0" };
            },
            read: async (ref) => {
                if (ref.id !== "same") throw new FcmError("INVALID_REFERENCE", `Invalid reference ID: ${ref.id}`);
                return { ...sd(url, "1.0.0"), id: "same" };
            },
            searchEntries: async () => [
                { id: "same", resourceType: "StructureDefinition", indexVersion: 1, url, version: "1.0.0" },
            ],
        });

    test("the same id from two resolvers: each resource is read from its own, ids handed out stay", async () => {
        const chain = chainManagers(sameId(A), sameId(B));
        await chain.init();
        const a = await chain.resolveEntry(A);
        expect((await chain.resolve(A)).url).toBe(A);
        expect((await chain.resolve(B)).url).toBe(B);
        expect((await chain.read(a)).url).toBe(A);
        const found = await chain.search({});
        expect(found.map((r) => r.url)).toEqual([A, B]);
        const ids = (await chain.searchEntries({})).map((e) => e.id);
        expect(new Set(ids).size).toBe(2);
    });

    test("an id of the chain that a manager uses itself is not given twice", async () => {
        const C = "http://example.org/StructureDefinition/C";
        const entryOf = (url: string, id: string) => ({
            id,
            resourceType: "StructureDefinition",
            indexVersion: 1,
            url,
            version: "1.0.0",
        });
        const first = createResolver({
            resolveEntry: async (u) => {
                if (u === A) return entryOf(A, "x");
                if (u === C) return entryOf(C, "chain-1/x");
                throw new FcmError("NOT_FOUND", `Cannot resolve canonical URL: ${u}`);
            },
            read: async (ref) => {
                if (ref.id === "x") return { ...sd(A, "1.0.0"), id: "x" };
                if (ref.id === "chain-1/x") return { ...sd(C, "1.0.0"), id: "chain-1/x" };
                throw new FcmError("INVALID_REFERENCE", `Invalid reference ID: ${ref.id}`);
            },
            searchEntries: async () => [entryOf(A, "x"), entryOf(C, "chain-1/x")],
        });
        const second = createResolver({
            resolveEntry: async (u) => {
                if (u === B) return entryOf(B, "x");
                throw new FcmError("NOT_FOUND", `Cannot resolve canonical URL: ${u}`);
            },
            read: async (ref) => {
                if (ref.id === "x") return { ...sd(B, "1.0.0"), id: "x" };
                throw new FcmError("INVALID_REFERENCE", `Invalid reference ID: ${ref.id}`);
            },
            searchEntries: async () => [entryOf(B, "x")],
        });
        const chain = chainManagers(first, second);
        await chain.init();
        const entries = await chain.searchEntries({});
        expect(new Set(entries.map((e) => e.id)).size).toBe(3);
        expect((await chain.search({})).map((r) => r.url)).toEqual([A, C, B]);
        const c = entries.find((e) => e.url === C);
        expect(c && (await chain.read(c)).url).toBe(C);
    });

    test("search parameters: in the order of the chain, not sorted again", async () => {
        const param = (code: string) => ({ resourceType: "SearchParameter", code, base: ["Patient"] }) as never;
        const withParams = (code: string): ReturnType<typeof createResolver> => {
            const r = createResolver({
                resolveEntry: async (u) => {
                    throw new FcmError("NOT_FOUND", `Cannot resolve canonical URL: ${u}`);
                },
                read: async (ref) => {
                    throw new FcmError("INVALID_REFERENCE", `Invalid reference ID: ${ref.id}`);
                },
            });
            return { ...r, getSearchParametersForResource: async () => [param(code)] };
        };
        const chain = chainManagers(withParams("z"), withParams("a"));
        await chain.init();
        expect((await chain.getSearchParametersForResource("Patient")).map((p) => p.code)).toEqual(["z", "a"]);
    });
});

describe("createCanonicalManager({ resolvers }): own resolvers between memory and the packages", () => {
    test("memory first, then the resolvers in order, then the installed packages", async () => {
        const fs = await import("node:fs/promises");
        const dir = "tmp/chain-resolvers-test";
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
        try {
            const first = oneUrl(A, "5.0.0");
            const second = oneUrl(B, "6.0.0");
            const m = createCanonicalManager({
                packages: [],
                workingDir: dir,
                resources: [sd(A, "3.0.0")],
                resolvers: [first.resolver, second.resolver],
            });
            await m.init();
            expect((await m.resolve(A)).version).toBe("3.0.0");
            expect(first.asked).toEqual([]);
            expect((await m.resolve(B)).version).toBe("6.0.0");
            expect(first.asked).toEqual([B]);
            expect(isNotFound(await caught(m.resolveEntry(X)))).toBe(true);
        } finally {
            await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
        }
    });
});
