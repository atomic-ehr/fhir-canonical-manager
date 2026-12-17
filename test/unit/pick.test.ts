import { describe, expect, it } from "bun:test";
import { createMemoryManager } from "../../src/memory.js";
import { pickEntry, pinnedVersions, rankCandidates } from "../../src/pick.js";
import type { IndexEntry } from "../../src/types/index.js";

const U = "http://x/P";
const entry = (name: string, version: string, v = "1"): IndexEntry =>
    ({
        id: `${name}/${v}`,
        resourceType: "StructureDefinition",
        indexVersion: 1,
        url: U,
        version: v,
        package: { name, version },
    }) as IndexEntry;
const A = entry("a", "1.0.0", "1");
const B = entry("b", "1.0.0", "2");
const C = entry("c", "1.0.0", "3");
const deps: Record<string, Record<string, string>> = {
    app: { mid: "1.0.0" },
    mid: { b: "1.0.0" },
    loop1: { loop2: "1.0.0" },
    loop2: { loop1: "1.0.0", c: "1.0.0" },
};
const depsOf = (pkg: { name: string }) => deps[pkg.name];
const from = (name: string) => ({ sourceContext: { package: { name, version: "1.0.0" } } });

describe("pickEntry: one rule for every manager", () => {
    it("a version asked for is that version or nothing", () => {
        expect(pickEntry([A, B], { version: "2" }, depsOf)).toBe(B);
        expect(pickEntry([A, B], { version: "9" }, depsOf)).toBeUndefined();
    });
    it("without a context: the first in the order given", () => {
        expect(pickEntry([A, B, C], undefined, depsOf)).toBe(A);
    });
    it("the package of the reference answers first", () => {
        expect(pickEntry([A, B, C], from("c"), depsOf)).toBe(C);
    });
    it("then its dependencies, transitively — not the first loaded", () => {
        expect(pickEntry([A, B, C], from("app"), depsOf)).toBe(B);
    });
    it("a cycle of dependencies ends; what none of them holds is the first loaded", () => {
        expect(pickEntry([A, B, C], from("loop1"), depsOf)).toBe(C);
        expect(pickEntry([A, B], from("loop1"), depsOf)).toBe(A);
    });
});

describe("createMemoryManager follows the dependencies of the package of the reference", () => {
    const sd = (v: string) => ({ resourceType: "StructureDefinition", url: U, version: v });
    it("app → mid → b answers with b's definition, not the first package's", async () => {
        const fcm = createMemoryManager({
            packages: [
                { name: "a", version: "1.0.0", resources: [sd("1")] },
                { name: "b", version: "1.0.0", resources: [sd("2")] },
                { name: "mid", version: "1.0.0", dependencies: { b: "1.0.0" }, resources: [] },
                { name: "app", version: "1.0.0", dependencies: { mid: "1.0.0" }, resources: [] },
            ],
        });
        await fcm.init();
        expect((await fcm.resolve(U, from("app"))).version).toBe("2");
        expect((await fcm.resolve(U)).version).toBe("1");
    });
});

describe("the package of the reference is read in its own version (review)", () => {
    const sd = (v: string) => ({ resourceType: "StructureDefinition", url: U, version: v });
    const at = (name: string, version: string) => ({ sourceContext: { package: { name, version } } });
    const base = [
        { name: "a", version: "1.0.0", resources: [sd("a")] },
        { name: "b", version: "1.0.0", resources: [sd("b")] },
        { name: "c", version: "1.0.0", resources: [sd("c")] },
    ];

    it("app#1 → b and app#2 → c: each version chooses by its own manifest", async () => {
        const fcm = createMemoryManager({
            packages: [
                ...base,
                { name: "app", version: "1", dependencies: { b: "1.0.0" }, resources: [] },
                { name: "app", version: "2", dependencies: { c: "1.0.0" }, resources: [] },
            ],
        });
        await fcm.init();
        expect((await fcm.resolve(U, at("app", "1"))).version).toBe("b");
        expect((await fcm.resolve(U, at("app", "2"))).version).toBe("c");
    });

    it("another version of the package loaded: its manifest does not choose — the first entry does", async () => {
        const fcm = createMemoryManager({
            packages: [...base, { name: "app", version: "2", dependencies: { c: "1.0.0" }, resources: [] }],
        });
        await fcm.init();
        expect((await fcm.resolve(U, at("app", "1"))).version).toBe("a");
    });
});

describe("pinnedVersions: what the catalog ranks by", () => {
    const deps: Record<string, Record<string, string>> = {
        app: { mid: "1.0.0" },
        mid: { b: "1.0.0", a: "3.0.0" },
        b: { a: "2.0.0" },
    };
    const of = (pkg: { name: string }) => deps[pkg.name];
    it("transitive, nearest first; the first pin of a name wins", () => {
        const pins = pinnedVersions({ name: "app", version: "1.0.0" }, of);
        expect([...pins]).toEqual([
            ["mid", "1.0.0"],
            ["b", "1.0.0"],
            ["a", "3.0.0"],
        ]);
    });
    it("the package of the reference is asked in its own version (exact), its dependencies by name", () => {
        const asked: [string, boolean][] = [];
        pinnedVersions({ name: "app", version: "1.0.0" }, (pkg, exact) => {
            asked.push([pkg.name, exact]);
            return deps[pkg.name];
        });
        expect(asked[0]).toEqual(["app", true]);
        expect(asked.slice(1).every(([, exact]) => exact === false)).toBe(true);
    });
});

describe("the second review: every edge in its own version; the catalog keeps nearest first", () => {
    const sd = (v: string) => ({ resourceType: "StructureDefinition", url: U, version: v });
    const at = (name: string, version: string) => ({ sourceContext: { package: { name, version } } });

    it("an intermediate edge reads mid#1, not mid#2 that was loaded too", async () => {
        const fcm = createMemoryManager({
            packages: [
                { name: "a", version: "1.0.0", resources: [sd("a")] },
                { name: "b", version: "1.0.0", resources: [sd("b")] },
                { name: "c", version: "1.0.0", resources: [sd("c")] },
                { name: "mid", version: "1", dependencies: { b: "1.0.0" }, resources: [] },
                { name: "mid", version: "2", dependencies: { c: "1.0.0" }, resources: [] },
                { name: "app", version: "1", dependencies: { mid: "1" }, resources: [] },
            ],
        });
        await fcm.init();
        expect((await fcm.resolve(U, at("mid", "1"))).version).toBe("b");
        expect((await fcm.resolve(U, at("app", "1"))).version).toBe("b");
    });

    it("rankCandidates: the nearest pin first, not the newest of the pinned", () => {
        const pinned = new Map([
            ["b", "1.0.0"],
            ["c", "2.0.0"],
        ]);
        const cmp = (x: string, y: string) => x.localeCompare(y, undefined, { numeric: true });
        const ranked = rankCandidates(
            [
                { name: "c", version: "2.0.0" },
                { name: "b", version: "1.0.0" },
                { name: "d", version: "9.0.0" },
            ],
            pinned,
            undefined,
            cmp,
        );
        expect(ranked.map((e) => e.name)).toEqual(["b", "c", "d"]);
    });
});
