import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createCanonicalManager, isFcmError, isNotFound } from "../../../src";

// Which entry answers a url (README, "Which entry answers") — over packages on disk.
const U = "http://example.org/fhir/StructureDefinition/Chosen";
const caught = async (p: Promise<unknown>): Promise<unknown> =>
    p.then(
        () => undefined,
        (e) => e,
    );

describe("the manager of installed packages chooses by the rule of pick.ts", () => {
    const tmpRoot = path.join(process.cwd(), "tmp", "choice-tests");
    let n = 0;
    const dir = () => path.join(tmpRoot, `wd-${++n}`);
    // A local package: its dependencies, and — when `version` is given — one resource of url U
    // in that version of the resource, with that `max`.
    const pkg = async (
        name: string,
        dependencies: string[] = [],
        resource?: { version?: string; max?: string; indexed?: false },
    ): Promise<{ name: string; version: string; path: string; dependencies: string[] }> => {
        const folder = path.join(tmpRoot, "src", name);
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(path.join(folder, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
        const files = resource
            ? [
                  {
                      filename: "StructureDefinition-Chosen.json",
                      resourceType: "StructureDefinition",
                      id: "Chosen",
                      url: U,
                      // `indexed: false` — an index that does not say the version its file has.
                      ...(resource.version && resource.indexed !== false ? { version: resource.version } : {}),
                  },
              ]
            : [];
        await fs.writeFile(path.join(folder, ".index.json"), JSON.stringify({ "index-version": 1, files }));
        if (resource) {
            await fs.writeFile(
                path.join(folder, "StructureDefinition-Chosen.json"),
                JSON.stringify({
                    resourceType: "StructureDefinition",
                    id: "Chosen",
                    url: U,
                    ...(resource.version ? { version: resource.version } : {}),
                    max: resource.max ?? "1",
                }),
            );
        }
        return { name, version: "1.0.0", path: folder, dependencies };
    };
    const managerOf = async (
        packages: Awaited<ReturnType<typeof pkg>>[],
        choice?: Parameters<typeof createCanonicalManager>[0]["choice"],
    ) => {
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            // The dependencies are the local packages beside: nothing is asked of a registry.
            skipLocalDependencyInstall: true,
            ...(choice ? { choice } : {}),
        });
        for (const p of packages) await m.addLocalPackage(p);
        await m.init();
        return m;
    };
    const from = (name: string) => ({ sourceContext: { package: { name, version: "1.0.0" } } });

    beforeAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(tmpRoot, { recursive: true });
    });
    afterAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    });

    test("own package, then everything it depends on, then everything loaded — the most recent resource each time", async () => {
        const m = await managerOf([
            await pkg("ch.old", [], { version: "1.0.0" }),
            await pkg("ch.mid.dep", [], { version: "2.0.0" }),
            await pkg("ch.newest", [], { version: "3.0.0" }),
            await pkg("ch.mid", ["ch.mid.dep@1.0.0", "ch.old@1.0.0"]),
            await pkg("ch.app", ["ch.mid@1.0.0"]),
            await pkg("ch.own", ["ch.newest@1.0.0"], { version: "0.5.0" }),
            await pkg("ch.lonely"),
        ]);
        // No context: the newest resource loaded — not the first package by name (ch.mid.dep).
        expect((await m.resolveEntry(U)).version).toBe("3.0.0");
        // ch.app → ch.mid → { ch.mid.dep 2.0.0, ch.old 1.0.0 }: the newest of what it depends on.
        const viaDeps = await m.resolveEntry(U, from("ch.app"));
        expect([viaDeps.version, viaDeps.package?.name]).toEqual(["2.0.0", "ch.mid.dep"]);
        // Its own resource first, although what it depends on has a newer one.
        expect((await m.resolveEntry(U, from("ch.own"))).version).toBe("0.5.0");
        // A version asked for is that version.
        expect((await m.resolveEntry(U, { ...from("ch.app"), version: "1.0.0" })).package?.name).toBe("ch.old");
        expect(m.report().filter((e) => e.kind === "outside-context" || e.kind === "same-version")).toEqual([]);

        // Outside the context: answered from everything loaded, and said — once.
        for (let i = 0; i < 2; i++) expect((await m.resolveEntry(U, from("ch.lonely"))).version).toBe("3.0.0");
        expect(m.report().filter((e) => e.kind === "outside-context")).toEqual([
            {
                kind: "outside-context",
                url: U,
                context: { name: "ch.lonely", version: "1.0.0" },
                package: { name: "ch.newest", version: "1.0.0" },
                version: "3.0.0",
            },
        ]);
        // A package that is not installed is no context: nothing more is said.
        expect((await m.resolveEntry(U, from("ch.not.installed"))).version).toBe("3.0.0");
        expect(m.report().filter((e) => e.kind === "outside-context")).toHaveLength(1);
        await m.destroy();
    });

    test("a resource without a version is of the version of its package", async () => {
        const m = await managerOf([await pkg("nv.core", [], {}), await pkg("nv.ext", [], { version: "0.9.0" })]);
        // nv.core 1.0.0 has no version of its own: it counts as 1.0.0, newer than 0.9.0.
        expect((await m.resolveEntry(U)).package?.name).toBe("nv.core");
        expect((await m.resolveEntry(U, { version: "1.0.0" })).package?.name).toBe("nv.core");
        await m.destroy();
    });

    test("the same version in two packages: the one named first in the list answers, whatever the order of the disk", async () => {
        const zeta = await pkg("tie.zeta", [], { version: "2.0.0" });
        const alpha = await pkg("tie.alpha", [], { version: "2.0.0" });
        // The index reads tie.alpha first (the order of names); the list says tie.zeta.
        const m = await managerOf([zeta, alpha]);
        expect((await m.resolveEntry(U)).package?.name).toBe("tie.zeta");
        expect(m.report().filter((e) => e.kind === "same-version")).toEqual([
            {
                kind: "same-version",
                url: U,
                version: "2.0.0",
                packages: [
                    { name: "tie.zeta", version: "1.0.0" },
                    { name: "tie.alpha", version: "1.0.0" },
                ],
                chosen: { name: "tie.zeta", version: "1.0.0" },
            },
        ]);
        const other = await managerOf([alpha, zeta]);
        expect((await other.resolveEntry(U)).package?.name).toBe("tie.alpha");
        // A new index says it again: the report is of the index it was made over.
        await m.flushCache();
        await m.init();
        expect(m.report().filter((e) => e.kind === "same-version")).toEqual([]);
        await m.resolveEntry(U);
        expect(m.report().filter((e) => e.kind === "same-version")).toHaveLength(1);
        await m.destroy();
        await other.destroy();
    });

    test("choice.outsideContext: error — OUTSIDE_CONTEXT, not a miss; inside the context it answers", async () => {
        const m = await managerOf(
            [
                await pkg("oc.base", [], { version: "1.0.0" }),
                await pkg("oc.app", ["oc.base@1.0.0"]),
                await pkg("oc.lonely"),
            ],
            { outsideContext: "error" },
        );
        expect((await m.resolveEntry(U, from("oc.app"))).package?.name).toBe("oc.base");
        expect((await m.resolveEntry(U)).package?.name).toBe("oc.base");
        const error = await caught(m.resolve(U, from("oc.lonely")));
        expect(isFcmError(error, "OUTSIDE_CONTEXT")).toBe(true);
        expect(isNotFound(error)).toBe(false);
        expect(m.report().filter((e) => e.kind === "outside-context")).toEqual([]);
        await m.destroy();
    });

    test("choice.several: error for more than one; errorIfDifferent reads the resources as their packages hold them", async () => {
        const one = await pkg("sv.one", [], { version: "1.0.0", max: "1" });
        const same = await pkg("sv.same", [], { version: "2.0.0", max: "1" });
        const differs = await pkg("sv.differs", [], { version: "3.0.0", max: "*" });

        const strict = await managerOf([one, same], { several: "error" });
        const ambiguous = await caught(strict.resolveEntry(U));
        expect(isFcmError(ambiguous, "AMBIGUOUS")).toBe(true);
        expect(isNotFound(ambiguous)).toBe(false);
        expect(String((ambiguous as Error).message)).toContain("sv.one#1.0.0");
        // Named, the question has one answer.
        expect((await strict.resolveEntry(U, { version: "1.0.0" })).package?.name).toBe("sv.one");
        expect((await strict.resolveEntry(U, { package: "sv.same" })).version).toBe("2.0.0");
        await strict.destroy();

        // The version is a part of the resource: two versions are two resources.
        const lenient = await managerOf([one, same], { several: "errorIfDifferent" });
        expect(isFcmError(await caught(lenient.resolveEntry(U)), "AMBIGUOUS")).toBe(true);
        await lenient.destroy();

        // The same resource published in two packages is one answer.
        const twin = await pkg("sv.twin", [], { version: "1.0.0", max: "1" });
        const twins = await managerOf([one, twin], { several: "errorIfDifferent" });
        expect((await twins.resolveEntry(U)).package?.name).toBe("sv.one");
        await twins.destroy();

        const mixed = await managerOf([one, twin, differs], { several: "errorIfDifferent" });
        expect(isFcmError(await caught(mixed.resolveEntry(U)), "AMBIGUOUS")).toBe(true);
        await mixed.destroy();
    });

    test("the version of a resource is read from its file when the index of the package does not say it", async () => {
        const m = await managerOf([
            await pkg("iv.silent", [], { version: "9.0.0", indexed: false }),
            await pkg("iv.said", [], { version: "2.0.0" }),
        ]);
        // 9.0.0 is the newest — not "1.0.0", the version of the package that holds it.
        const newest = await m.resolveEntry(U);
        expect([newest.version, newest.package?.name]).toEqual(["9.0.0", "iv.silent"]);
        expect((await m.resolveEntry(U, { version: "9.0.0" })).package?.name).toBe("iv.silent");
        expect(((await m.resolve(U, { version: "9.0.0" })) as { version?: string }).version).toBe("9.0.0");
        // The version of the package is not a version of the resource that says its own.
        expect(isNotFound(await caught(m.resolveEntry(U, { version: "1.0.0" })))).toBe(true);
        await m.destroy();
    });

    test("a resource read is the resource of the file: its own id, not the id of the index entry", async () => {
        const held = await pkg("id.held", [], { version: "1.0.0" });
        // A second resource of the package: no id of its own (an index entry must name one).
        const U2 = `${U}-without-id`;
        await fs.writeFile(
            path.join(held.path, "StructureDefinition-NoId.json"),
            JSON.stringify({ resourceType: "StructureDefinition", url: U2, version: "1.0.0" }),
        );
        // A third the index calls a StructureDefinition and the file does not.
        const U3 = `${U}-other-kind`;
        await fs.writeFile(
            path.join(held.path, "StructureDefinition-Other.json"),
            JSON.stringify({ resourceType: "ValueSet", id: "Other", url: U3 }),
        );
        const index = JSON.parse(await fs.readFile(path.join(held.path, ".index.json"), "utf-8"));
        index.files.push(
            { filename: "StructureDefinition-NoId.json", resourceType: "StructureDefinition", id: "NoId", url: U2 },
            { filename: "StructureDefinition-Other.json", resourceType: "StructureDefinition", id: "Other", url: U3 },
        );
        await fs.writeFile(path.join(held.path, ".index.json"), JSON.stringify(index));
        const m = await managerOf([held]);

        const entry = await m.resolveEntry(U);
        const resource = await m.read(entry);
        expect(resource.id).toBe("Chosen");
        expect(entry.id).not.toBe("Chosen");
        expect((await m.resolve(U)).id).toBe("Chosen");
        expect((await m.search({ url: U })).map((r) => r.id)).toEqual(["Chosen"]);
        // No id in the file is no id in the answer — the entry still reads it.
        const without = await m.resolve(U2);
        expect("id" in without).toBe(false);
        expect(without.url).toBe(U2);
        // The index is how a resource is found: a file of another kind is not what was asked for.
        const other = await caught(m.resolve(U3));
        expect(isFcmError(other, "READ_FAILED")).toBe(true);
        expect(String((other as Error).message)).toContain("is a ValueSet");
        await m.destroy();
    });

    test("a file the index lists without a version and that is not JSON: said in the report, and reading it fails", async () => {
        const broken = await pkg("bad.json", [], { version: "9.0.0", indexed: false });
        const file = path.join(broken.path, "StructureDefinition-Chosen.json");
        await fs.writeFile(file, "{");
        const m = await managerOf([broken]);
        // The entry of the index stands — the index is what names the resources of a package.
        const entry = await m.resolveEntry(U);
        expect(entry.package?.name).toBe("bad.json");
        // What is wrong with it is not a silent miss: the report names the file.
        const skipped = m.report().filter((e) => e.kind === "skipped");
        expect(skipped).toHaveLength(1);
        expect(skipped[0]).toMatchObject({ kind: "skipped" });
        expect((skipped[0] as { file: string }).file).toEndWith("StructureDefinition-Chosen.json");
        expect((skipped[0] as { reason: string }).reason).toContain("not JSON");
        expect(isFcmError(await caught(m.read(entry)), "READ_FAILED")).toBe(true);
        await m.destroy();
    });

    test("a file the index lists without a version and that cannot be read is an error of the build, not a version of the package", async () => {
        const unreadable = await pkg("bad.io", [], { version: "9.0.0", indexed: false });
        const file = path.join(unreadable.path, "StructureDefinition-Chosen.json");
        // There, and not a file that can be read: a folder of that name.
        await fs.rm(file);
        await fs.mkdir(file);
        const m = createCanonicalManager({ packages: [], workingDir: dir(), skipLocalDependencyInstall: true });
        // Adding a package builds the index: that is where the file is looked into.
        const failed = await caught(m.addLocalPackage(unreadable));
        expect(failed).toBeInstanceOf(Error);
        const chain: string[] = [];
        for (let e = failed as { code?: string; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
            if (e.code) chain.push(e.code);
        }
        expect(chain).toContain("IO_FAILED");
        await m.destroy();
    });

    test("a name every object has is a name like any other: constructor, __proto__, toString", async () => {
        const workingDir = dir();
        const held = await pkg("names.held", [], { version: "1.0.0" });
        const ask = async (m: ReturnType<typeof createCanonicalManager>) => {
            for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
                // A package of that name is not held: the reference is answered from what is loaded.
                const entry = await m.resolveEntry(U, { sourceContext: { package: { name, version: "1" } } });
                expect(entry.package?.name).toBe("names.held");
                // A url of that name is a url nothing has.
                expect(isFcmError(await caught(m.resolveEntry(name)), "NOT_FOUND")).toBe(true);
                expect(await m.searchEntries({ url: name })).toEqual([]);
                expect(isFcmError(await caught(m.packageJson(name)), "PACKAGE_NOT_FOUND")).toBe(true);
            }
        };
        const cold = createCanonicalManager({ packages: [], workingDir, skipLocalDependencyInstall: true });
        await cold.addLocalPackage(held);
        await cold.init();
        await ask(cold);
        await cold.destroy();
        // The same over the record read back from the disk.
        const warm = createCanonicalManager({ packages: [], workingDir, skipLocalDependencyInstall: true });
        await warm.addLocalPackage(held);
        await warm.init();
        await ask(warm);
        await warm.destroy();
    });

    test("what a patch of a resource says is in the report of the manager", async () => {
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            skipLocalDependencyInstall: true,
            patches: {
                fhirResource: [
                    (_pkg, resource, report) => {
                        report({ kind: "deprecation", message: `read ${String(resource.url)}` });
                        return undefined;
                    },
                ],
            },
        });
        await m.addLocalPackage(await pkg("said.a", [], { version: "1.0.0" }));
        await m.init();
        const said = () => m.report().filter((e) => e.kind === "deprecation");
        expect(said()).toEqual([]);

        await m.read(await m.resolveEntry(U));
        expect(said()).toEqual([{ kind: "deprecation", message: `read ${U}` }]);
        await m.destroy();
    });

    test("a misspelt choice is INVALID_CONFIG when the manager is made", () => {
        expect(() =>
            createCanonicalManager({ packages: [], workingDir: dir(), choice: { several: "first" as never } }),
        ).toThrow("choice.several");
        expect(() =>
            createCanonicalManager({ packages: [], workingDir: dir(), choice: { outsideContext: "warn" as never } }),
        ).toThrow("choice.outsideContext");
    });
});
