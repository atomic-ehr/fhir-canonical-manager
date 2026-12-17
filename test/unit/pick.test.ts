import { describe, expect, it } from "bun:test";
import { createMemoryManager } from "../../src/memory.js";
import { pickEntry } from "../../src/pick.js";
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
