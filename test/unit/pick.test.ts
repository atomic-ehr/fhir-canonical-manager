import { describe, expect, it } from "bun:test";
import { isFcmError, isNotFound } from "../../src/errors.js";
import { createMemoryManager } from "../../src/memory.js";
import type { Packages } from "../../src/pick.js";
import {
    checkedChoice,
    dependencyClosure,
    pickEntry,
    rankCandidates,
    settleChoice,
    versionOf,
} from "../../src/pick.js";
import type { IndexEntry, PackageId } from "../../src/types/index.js";
import { compareBy, schemeOf } from "../../src/version.js";

const U = "http://x/P";
// An entry of `url` U: the package it is in, and the version of the resource (none when undefined).
const entry = (name: string, version: string, v?: string): IndexEntry =>
    ({
        id: `${name}#${version}/${v ?? "-"}`,
        resourceType: "StructureDefinition",
        indexVersion: 1,
        url: U,
        ...(v === undefined ? {} : { version: v }),
        package: { name, version },
    }) as IndexEntry;
const A = entry("a", "1.0.0", "1.0.0");
const B = entry("b", "1.0.0", "2.0.0");
const C = entry("c", "1.0.0", "3.0.0");
const deps: Record<string, Record<string, string>> = {
    a: {},
    b: {},
    c: {},
    app: { mid: "1.0.0" },
    mid: { b: "1.0.0", a: "1.0.0" },
    loop1: { loop2: "1.0.0" },
    loop2: { loop1: "1.0.0", a: "1.0.0" },
    lonely: {},
};
// What a manager holds: every package of `tree` in version 1.0.0, or — a key written
// name#version — in that version.
const holding = (tree: Record<string, Record<string, string>>): Packages => {
    const manifests = new Map(Object.entries(tree).map(([key, d]) => [key.includes("#") ? key : `${key}#1.0.0`, d]));
    return {
        dependenciesOf: (pkg) => manifests.get(`${pkg.name}#${pkg.version}`),
        versionsOf: (name) =>
            [...manifests.keys()].filter((key) => key.startsWith(`${name}#`)).map((key) => key.slice(name.length + 1)),
    };
};
const held = holding(deps);
const from = (name: string, version = "1.0.0") => ({ sourceContext: { package: { name, version } } });
const caught = async (p: Promise<unknown>): Promise<unknown> =>
    p.then(
        () => undefined,
        (e) => e,
    );

describe("the order of versions (docs/pinning.md)", () => {
    const newest = (versions: string[]) => [...versions].sort(compareBy(schemeOf(versions))).pop();
    it("semver when every version looks like semver: numbers as numbers, a pre-release older than its release", () => {
        expect(schemeOf(["4.0.1", "5.2.0", "1.0", "6.1.0-snapshot1"])).toBe("semver");
        expect(newest(["4.0.1", "10.0.0", "9.9.9"])).toBe("10.0.0");
        expect(newest(["5.2.0", "5.2.0-ballot"])).toBe("5.2.0");
        expect(newest(["1.0", "1.0.1"])).toBe("1.0.1");
        // Numbers longer than a double holds exactly are still numbers.
        expect(newest(["1.0.9007199254740993", "1.0.9007199254740992"])).toBe("1.0.9007199254740993");
        expect(newest(["1.0.9007199254740992", "1.0.9007199254740993"])).toBe("1.0.9007199254740993");
    });
    it("dates when every version looks like a date, with or without dashes", () => {
        expect(schemeOf(["2024-06-30", "20230101", "2025"])).toBe("date");
        expect(newest(["2024-06-30", "20250101", "2023"])).toBe("20250101");
        expect(newest(["2024", "2024-06"])).toBe("2024-06");
        // With and without dashes in one set: compared as dates, not as text ("2" sorts after "-").
        expect(newest(["20240630", "2024-07-01"])).toBe("2024-07-01");
    });
    it("anything else, or a set that is not of one kind: alphabetically — one scheme for the whole set", () => {
        expect(schemeOf(["draft", "final"])).toBe("text");
        expect(schemeOf(["4.0.1", "2024-06-30"])).toBe("text");
        expect(schemeOf(["4.0.1", "v5"])).toBe("text");
        // By text 9.0.0 is after 10.0.0: the set is not semver, so it is not compared as semver.
        expect(newest(["10.0.0", "9.0.0", "release"])).toBe("release");
        expect(newest(["10.0.0", "9.0.0", "a"])).toBe("a");
        expect([...["10.0.0", "9.0.0", "a"]].sort(compareBy("text"))).toEqual(["10.0.0", "9.0.0", "a"]);
    });
});

describe("pickEntry: one rule for every manager", () => {
    it("a version asked for is that version or nothing", () => {
        expect(pickEntry([A, B], { version: "2.0.0" }, held)?.entry).toBe(B);
        expect(pickEntry([A, B], { version: "9" }, held)).toBeUndefined();
        expect(pickEntry([A, B], { package: "a" }, held)?.entry).toBe(A);
    });
    it("without a context: the most recent version of the resource among everything loaded, not the first", () => {
        const choice = pickEntry([A, B, C], undefined, held);
        expect(choice?.entry).toBe(C);
        expect(choice).toMatchObject({ scope: "loaded", outside: false });
        expect(choice?.candidates).toEqual([A, B, C]);
        expect(pickEntry([C, B, A], undefined, held)?.entry).toBe(C);
    });
    it("the package of the reference answers first, also when a dependency has a newer version", () => {
        const own = entry("app", "1.0.0", "0.1.0");
        const choice = pickEntry([A, B, C, own], from("app"), held);
        expect(choice?.entry).toBe(own);
        expect(choice).toMatchObject({ scope: "own", outside: false });
    });
    it("then everything it depends on, transitively: the most recent of them, not the nearest and not the newest loaded", () => {
        // app → mid → { b, a }: b holds 2.0.0, a holds 1.0.0; c (3.0.0) is loaded but not depended on.
        const choice = pickEntry([A, B, C], from("app"), held);
        expect(choice?.entry).toBe(B);
        expect(choice).toMatchObject({ scope: "dependencies", outside: false });
        expect(choice?.candidates).toEqual([A, B]);
        // The order the dependencies are named in decides nothing.
        expect(pickEntry([B, A, C], from("app"), holding({ ...deps, mid: { a: "1.0.0", b: "1.0.0" } }))?.entry).toBe(B);
    });
    it("a dependency that is held and has not the url does not let another version of it answer", () => {
        // app → b#1.0.0, which is held and has not the url; b#2.0.0 is held too and has it.
        const packages = holding({ app: { b: "1.0.0" }, "b#1.0.0": {}, "b#2.0.0": {} });
        const other = entry("b", "2.0.0", "2.0.0");
        const choice = pickEntry([other], from("app"), packages);
        expect(choice).toMatchObject({ scope: "loaded", outside: true });
        // The version the edge names is not held: every version held answers for it.
        const ranged = holding({ app: { b: "^1.0.0" }, "b#1.0.0": {}, "b#2.0.0": {} });
        expect(pickEntry([other], from("app"), ranged)).toMatchObject({ scope: "dependencies", outside: false });
    });
    it("two versions of a dependency held: what each depends on is its own", () => {
        const packages = holding({
            app: { mid: "^1.0.0" },
            "mid#1.0.0": { a: "1.0.0" },
            "mid#2.0.0": { c: "1.0.0" },
            a: {},
            c: {},
        });
        expect(pickEntry([A, B, C], from("app"), packages)?.candidates).toEqual([A, C]);
    });
    it("a cycle of dependencies ends", () => {
        expect(pickEntry([A, B, C], from("loop1"), held)?.entry).toBe(A);
    });
    it("a url that neither the package nor what it depends on has: the most recent loaded, and it is said to be outside", () => {
        const choice = pickEntry([A, B, C], from("lonely"), held);
        expect(choice?.entry).toBe(C);
        expect(choice).toMatchObject({ scope: "loaded", outside: true });
    });
    it("a package the manager does not hold is no context: the most recent loaded, not outside", () => {
        const choice = pickEntry([A, B, C], from("unknown"), held);
        expect(choice?.entry).toBe(C);
        expect(choice).toMatchObject({ scope: "loaded", outside: false });
    });
    it("a resource without a version has the version of its package; with neither it is the latest", () => {
        const noVersion = entry("core", "4.0.1");
        expect(versionOf(noVersion)).toBe("4.0.1");
        expect(pickEntry([noVersion, entry("ext", "5.2.0", "5.2.0")], undefined, held)?.entry.package?.name).toBe(
            "ext",
        );
        expect(pickEntry([noVersion, entry("old", "9.0.0", "1.0.0")], undefined, held)?.entry).toBe(noVersion);
        expect(pickEntry([noVersion], { version: "4.0.1" }, held)?.entry).toBe(noVersion);
        const bare = { id: "bare", resourceType: "StructureDefinition", indexVersion: 1, url: U } as IndexEntry;
        expect(versionOf(bare)).toBeUndefined();
        expect(pickEntry([C, bare], undefined, held)?.entry).toBe(bare);
        expect(pickEntry([bare, C], undefined, held)?.entry).toBe(bare);
    });
    it("the same version in two packages is a tie: the order the packages were given decides, and both are named", () => {
        const first = entry("zeta", "1.0.0", "2.0.0");
        const second = entry("alpha", "1.0.0", "2.0.0");
        const order = ["zeta", "alpha"];
        const orderOf = (pkg: PackageId | undefined) => (pkg ? order.indexOf(pkg.name) : 99);
        // The index lists alpha first (the order of the disk); the list of the user says zeta.
        const choice = pickEntry([second, A, first], undefined, held, orderOf);
        expect(choice?.entry).toBe(first);
        expect(choice?.tied).toEqual([first, second]);
        // Without an order the index decides — and the tie is still told.
        expect(pickEntry([second, A, first], undefined, held)?.tied).toEqual([second, first]);
        expect(pickEntry([A, B], undefined, held)?.tied).toEqual([B]);
    });
});

describe("dependencyClosure and rankCandidates: what resolveMissing asks the catalog for", () => {
    const tree: Record<string, Record<string, string>> = {
        app: { mid: "1.0.0", x: "1.0.0" },
        mid: { b: "1.0.0", a: "3.0.0" },
        b: { a: "2.0.0" },
        x: { a: "3.0.0" },
    };
    const app = { name: "app", version: "1.0.0" };
    const ids = (list: PackageId[]) => list.map((p) => `${p.name}#${p.version}`);
    it("the edges as they are written, breadth first, once by name and version: two versions of one package are two edges", () => {
        // a is not held: an edge names it all the same — a catalog may have it.
        const closure = dependencyClosure(app, holding(tree));
        expect(ids(closure.edges)).toEqual(["mid#1.0.0", "x#1.0.0", "b#1.0.0", "a#3.0.0", "a#2.0.0"]);
        expect(ids(closure.held)).toEqual(["mid#1.0.0", "x#1.0.0", "b#1.0.0"]);
    });
    it("an edge leads to the version it names when it is held, and to no other", () => {
        const packages = holding({
            app: { b: "1.0.0" },
            "b#1.0.0": { c: "1.0.0" },
            "b#2.0.0": { d: "1.0.0" },
            c: {},
            d: {},
        });
        expect(ids(dependencyClosure(app, packages).held)).toEqual(["b#1.0.0", "c#1.0.0"]);
    });
    it("an edge to a version that is not held leads to every version that is, each walked by its own manifest", () => {
        const packages = holding({
            app: { b: "^1.0.0" },
            "b#1.0.0": { c: "1.0.0" },
            "b#2.0.0": { d: "1.0.0" },
            c: {},
            d: {},
        });
        expect(ids(dependencyClosure(app, packages).held)).toEqual(["b#1.0.0", "b#2.0.0", "c#1.0.0", "d#1.0.0"]);
    });
    it("a package is walked by the manifest of its own version, never of another one held", () => {
        const packages = holding({ "app#1.0.0": { a: "1.0.0" }, "app#2.0.0": { b: "1.0.0" }, a: {}, b: {} });
        expect(ids(dependencyClosure({ name: "app", version: "2.0.0" }, packages).held)).toEqual(["b#1.0.0"]);
        expect(dependencyClosure({ name: "app", version: "3.0.0" }, packages)).toEqual({ edges: [], held: [] });
    });
    it("candidates: what the context depends on first, nearest first; then the version asked for; then the newest", () => {
        const closure = [
            { name: "b", version: "1.0.0" },
            { name: "c", version: "2.0.0" },
        ];
        const candidates = [
            { name: "c", version: "2.0.0" },
            { name: "d", version: "9.0.0" },
            { name: "d", version: "10.0.0" },
            { name: "b", version: "1.0.0" },
            { name: "b", version: "7.0.0" },
        ];
        const names = (ranked: { name: string; version: string }[]) => ranked.map((e) => `${e.name}#${e.version}`);
        expect(names(rankCandidates(candidates, closure, undefined))).toEqual([
            "b#1.0.0",
            "c#2.0.0",
            "d#10.0.0",
            "d#9.0.0",
            "b#7.0.0",
        ]);
        expect(names(rankCandidates(candidates, [], "9.0.0"))[0]).toBe("d#9.0.0");
        // A range names no version: it ranks nothing.
        expect(names(rankCandidates(candidates, [{ name: "b", version: "^1.0.0" }], undefined))[0]).toBe("d#10.0.0");
    });
});

describe("settleChoice: what the settings make of a choice", () => {
    const same = async () => ({ resourceType: "StructureDefinition", url: U });
    const defaults = checkedChoice(undefined);
    it("the defaults answer: nothing to say about one candidate", async () => {
        const choice = pickEntry([A], undefined, held);
        if (!choice) throw new Error("no choice");
        expect(await settleChoice(U, undefined, choice, defaults, same)).toEqual({ entry: A, said: [] });
    });
    it("outside the context: answered and reported by default, OUTSIDE_CONTEXT when the setting says so", async () => {
        const options = from("lonely");
        const choice = pickEntry([A, C], options, held);
        if (!choice) throw new Error("no choice");
        expect((await settleChoice(U, options, choice, defaults, same)).said).toEqual([
            {
                kind: "outside-context",
                url: U,
                context: { name: "lonely", version: "1.0.0" },
                package: { name: "c", version: "1.0.0" },
                version: "3.0.0",
            },
        ]);
        const error = await caught(settleChoice(U, options, choice, checkedChoice({ outsideContext: "error" }), same));
        expect(isFcmError(error, "OUTSIDE_CONTEXT")).toBe(true);
        expect(isNotFound(error)).toBe(false);
        expect(String((error as Error).message)).toContain("lonely#1.0.0");
    });
    it("several candidates: the newest by default; an error; an error only when they are different resources", async () => {
        const choice = pickEntry([A, B], undefined, held);
        if (!choice) throw new Error("no choice");
        expect((await settleChoice(U, undefined, choice, defaults, same)).entry).toBe(B);
        const error = await caught(settleChoice(U, undefined, choice, checkedChoice({ several: "error" }), same));
        expect(isFcmError(error, "AMBIGUOUS")).toBe(true);
        expect(isNotFound(error)).toBe(false);
        // The same JSON whatever the order of its keys is the same resource.
        const reordered = async (e: IndexEntry) =>
            e === A ? { url: U, a: { y: 1, x: [2, { q: 1, p: 2 }] } } : { a: { x: [2, { p: 2, q: 1 }], y: 1 }, url: U };
        const lenient = checkedChoice({ several: "errorIfDifferent" });
        expect((await settleChoice(U, undefined, choice, lenient, reordered)).entry).toBe(B);
        const differs = async (e: IndexEntry) => ({ url: U, max: e === A ? "1" : "*" });
        expect(isFcmError(await caught(settleChoice(U, undefined, choice, lenient, differs)), "AMBIGUOUS")).toBe(true);
        // One candidate is never several, and its content is not read.
        const one = pickEntry([A], undefined, held);
        if (!one) throw new Error("no choice");
        const never = async () => {
            throw new Error("read");
        };
        expect((await settleChoice(U, undefined, one, checkedChoice({ several: "error" }), never)).entry).toBe(A);
    });
    it("the same version in two packages is reported with the package that answered", async () => {
        const first = entry("zeta", "1.0.0", "2.0.0");
        const second = entry("alpha", "1.0.0", "2.0.0");
        const choice = pickEntry([second, first], undefined, held, (pkg) => (pkg?.name === "zeta" ? 0 : 1));
        if (!choice) throw new Error("no choice");
        expect((await settleChoice(U, undefined, choice, defaults, same)).said).toEqual([
            {
                kind: "same-version",
                url: U,
                version: "2.0.0",
                packages: [
                    { name: "zeta", version: "1.0.0" },
                    { name: "alpha", version: "1.0.0" },
                ],
                chosen: { name: "zeta", version: "1.0.0" },
            },
        ]);
    });
    it("a misspelt setting is INVALID_CONFIG, not the default", () => {
        expect(checkedChoice({})).toEqual({ outsideContext: "loaded", several: "newest" });
        for (const choice of [{ outsideContext: "fail" }, { several: "first" }]) {
            let error: unknown;
            try {
                checkedChoice(choice as never);
            } catch (e) {
                error = e;
            }
            expect(isFcmError(error, "INVALID_CONFIG")).toBe(true);
        }
        expect(() => createMemoryManager({ packages: [], choice: { several: "any" as never } })).toThrow(
            "choice.several",
        );
    });
});

describe("createMemoryManager chooses by the same rule", () => {
    const sd = (v: string, extra: Record<string, unknown> = {}) => ({
        resourceType: "StructureDefinition",
        url: U,
        version: v,
        ...extra,
    });
    const at = (name: string, version: string) => ({ sourceContext: { package: { name, version } } });
    const base = [
        { name: "a", version: "1.0.0", resources: [sd("1.0.0")] },
        { name: "b", version: "1.0.0", resources: [sd("2.0.0")] },
        { name: "c", version: "1.0.0", resources: [sd("3.0.0")] },
    ];

    it("app → mid → b answers with b's definition, not the newest loaded; without a context the newest", async () => {
        const fcm = createMemoryManager({
            packages: [
                ...base,
                { name: "mid", version: "1.0.0", dependencies: { b: "1.0.0" }, resources: [] },
                { name: "app", version: "1.0.0", dependencies: { mid: "1.0.0" }, resources: [] },
            ],
        });
        await fcm.init();
        expect((await fcm.resolve(U, at("app", "1.0.0"))).version).toBe("2.0.0");
        expect((await fcm.resolve(U)).version).toBe("3.0.0");
        expect(fcm.report()).toEqual([]);
    });

    it("app#1 → b and app#2 → c: each version chooses by its own manifest; another version of it is no context", async () => {
        const fcm = createMemoryManager({
            packages: [
                ...base,
                { name: "app", version: "1", dependencies: { b: "1.0.0" }, resources: [] },
                { name: "app", version: "2", dependencies: { a: "1.0.0" }, resources: [] },
            ],
        });
        await fcm.init();
        expect((await fcm.resolve(U, at("app", "1"))).version).toBe("2.0.0");
        expect((await fcm.resolve(U, at("app", "2"))).version).toBe("1.0.0");
        // app#3 is not held: its manifest is not known, the newest loaded answers and nothing is reported.
        expect((await fcm.resolve(U, at("app", "3"))).version).toBe("3.0.0");
        expect(fcm.report()).toEqual([]);
    });

    it("an intermediate edge reads mid#1, not mid#2 that was loaded too", async () => {
        const fcm = createMemoryManager({
            packages: [
                ...base,
                { name: "mid", version: "1", dependencies: { b: "1.0.0" }, resources: [] },
                { name: "mid", version: "2", dependencies: { c: "1.0.0" }, resources: [] },
                { name: "app", version: "1", dependencies: { mid: "1" }, resources: [] },
            ],
        });
        await fcm.init();
        expect((await fcm.resolve(U, at("mid", "1"))).version).toBe("2.0.0");
        expect((await fcm.resolve(U, at("app", "1"))).version).toBe("2.0.0");
    });

    it("a dependency that is held and has no such url does not let another version of it answer", async () => {
        const packages = [
            { name: "b", version: "1", resources: [] },
            { name: "b", version: "2", resources: [sd("2.0.0")] },
            { name: "a", version: "1", dependencies: { b: "1" }, resources: [] },
        ];
        // a → b#1, and b#1 is held: b#2 is not what a depends on.
        const strict = createMemoryManager({ packages, choice: { outsideContext: "error" } });
        expect(isFcmError(await caught(strict.resolveEntry(U, at("a", "1"))), "OUTSIDE_CONTEXT")).toBe(true);
        const lenient = createMemoryManager({ packages });
        expect((await lenient.resolveEntry(U, at("a", "1"))).package).toEqual({ name: "b", version: "2" });
        expect(lenient.report().map((e) => e.kind)).toEqual(["outside-context"]);
    });

    it("one context is one report, however its fields are ordered", async () => {
        const fcm = createMemoryManager({
            packages: [
                { name: "zeta", version: "1.0.0", resources: [sd("2.0.0")] },
                { name: "lonely", version: "1.0.0", resources: [] },
            ],
        });
        await fcm.resolveEntry(U, { sourceContext: { package: { name: "lonely", version: "1.0.0" } } });
        await fcm.resolveEntry(U, { sourceContext: { package: { version: "1.0.0", name: "lonely" } } });
        expect(fcm.report()).toEqual([
            {
                kind: "outside-context",
                url: U,
                context: { name: "lonely", version: "1.0.0" },
                package: { name: "zeta", version: "1.0.0" },
                version: "2.0.0",
            },
        ]);
        expect(Object.keys((fcm.report()[0] as { context: object }).context)).toEqual(["name", "version"]);
    });

    it("outside the context and the same version twice: answered, and said once in report()", async () => {
        const packages = [
            { name: "zeta", version: "1.0.0", resources: [sd("2.0.0", { id: "z" })] },
            { name: "alpha", version: "1.0.0", resources: [sd("2.0.0", { id: "z" })] },
            { name: "lonely", version: "1.0.0", resources: [] },
        ];
        const fcm = createMemoryManager({ packages });
        await fcm.init();
        for (let i = 0; i < 2; i++) {
            expect((await fcm.resolveEntry(U, at("lonely", "1.0.0"))).package?.name).toBe("zeta");
        }
        expect(fcm.report().map((e) => e.kind)).toEqual(["outside-context", "same-version"]);
        // What report() gives is a copy.
        (fcm.report()[0] as { url: string }).url = "changed";
        expect((fcm.report()[0] as { url: string }).url).toBe(U);

        const strict = createMemoryManager({
            packages,
            choice: { outsideContext: "error", several: "errorIfDifferent" },
        });
        expect(isFcmError(await caught(strict.resolveEntry(U, at("lonely", "1.0.0"))), "OUTSIDE_CONTEXT")).toBe(true);
        // The same resource in two packages is not "different": the id it was given with is compared, not the reference id.
        expect((await strict.resolveEntry(U)).package?.name).toBe("zeta");
        const differ = createMemoryManager({
            packages: [...packages, { name: "other", version: "1.0.0", resources: [sd("1.0.0", { id: "z" })] }],
            choice: { several: "errorIfDifferent" },
        });
        expect(isFcmError(await caught(differ.resolveEntry(U)), "AMBIGUOUS")).toBe(true);
        expect((await differ.resolveEntry(U, { version: "1.0.0" })).package?.name).toBe("other");
    });
});
