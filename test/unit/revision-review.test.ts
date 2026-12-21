import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CanonicalManager, chainManagers, createMemoryManager, createResolver, isFcmError } from "../../src";

// Review of dc90a5e (revision): an answer changes only when the revision does.

const A = "http://example.org/fhir/StructureDefinition/ReviewA";
const Z = "http://example.org/fhir/StructureDefinition/ReviewZ";
const SP = "http://example.org/fhir/SearchParameter/review-name";
const sd = (url: string) => ({ resourceType: "StructureDefinition", id: url.split("/").pop(), url, version: "1.0.0" });
const sp = () => ({
    resourceType: "SearchParameter",
    id: "review-name",
    url: SP,
    name: "name",
    code: "name",
    base: ["Patient"],
    type: "string",
    expression: "Patient.name",
});
const caught = (p: Promise<unknown>): Promise<unknown> =>
    p.then(
        () => undefined,
        (e) => e,
    );

describe("review of revision(): what is answered is not the index", () => {
    const tmpRoot = path.join(process.cwd(), "tmp", "revision-review-tests");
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
    const add = async (m: ReturnType<typeof CanonicalManager>, name: string, resources: Record<string, unknown>[]) =>
        m.addLocalPackage({ name, version: "1.0.0", path: await localPackage(name, resources) });

    beforeAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(tmpRoot, { recursive: true });
    });
    afterAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    });

    test("installed packages: a list, an entry, a manifest that the caller changes changes nothing", async () => {
        const m = CanonicalManager({ packages: [], workingDir: dir() });
        await m.init();
        await add(m, "review.a", [sd(A)]);
        const revision = m.revision();

        (await m.searchEntries({ url: A })).pop();
        (await m.searchEntries({})).length = 0;
        const entry = await m.resolveEntry(A);
        entry.url = "http://example.org/changed";
        (entry.package as { name: string }).name = "changed";
        for (const e of await m.searchEntries({ url: A })) e.version = "9.9.9";
        ((await m.packageJson("review.a")) as { name: string }).name = "changed";
        for (const id of await m.packages()) id.version = "9.9.9";

        expect(m.revision()).toBe(revision);
        const again = await m.resolveEntry(A);
        expect([again.url, again.version, again.package]).toEqual([A, "1.0.0", { name: "review.a", version: "1.0.0" }]);
        expect((await m.searchEntries({ url: A })).length).toBe(1);
        expect((await m.packageJson("review.a")).name).toBe("review.a");
        expect(await m.packages()).toEqual([{ name: "review.a", version: "1.0.0" }]);
        await m.destroy();
    });

    test("in memory: the resources given, the entries and the lists answered are copies", async () => {
        const given = { ...sp(), base: ["Patient"] };
        const m = createMemoryManager([given, sd(A)]);
        await m.init();

        given.base.push("Observation");
        given.code = "changed";
        expect((await m.resolve(SP)).base).toEqual(["Patient"]);
        expect((await m.getSearchParametersForResource("Observation")).length).toBe(0);

        (await m.searchEntries({ url: A })).pop();
        for (const e of await m.searchEntries({ url: A })) e.version = "9.9.9";
        const entry = await m.resolveEntry(A);
        entry.url = "http://example.org/changed";
        (entry.package as { name: string }).name = "changed";
        const again = await m.resolveEntry(A);
        expect([again.url, again.version, again.package?.name]).toEqual([A, "1.0.0", "#memory"]);
        expect((await m.searchEntries({ url: A })).length).toBe(1);
        expect(m.revision()).toBe(0);
    });

    test("search parameters: what is answered is a copy, the first time and every time after", async () => {
        const m = CanonicalManager({ packages: [], workingDir: dir() });
        await m.init();
        await add(m, "review.sp", [sp()]);

        const first = await m.getSearchParametersForResource("Patient");
        first[0]?.base.push("changed");
        first.pop();
        const second = await m.getSearchParametersForResource("Patient");
        expect(second.map((p) => p.base)).toEqual([["Patient"]]);
        second[0]?.base.push("changed");
        second.pop();
        expect((await m.getSearchParametersForResource("Patient")).map((p) => p.base)).toEqual([["Patient"]]);
        await m.destroy();
    });

    test("search parameters: a list read while the index was dropped is not kept for the next index", async () => {
        // The index is dropped in the middle of the read — from a patch, the one place inside it.
        let drop = false;
        const m = CanonicalManager({
            packages: [],
            workingDir: dir(),
            patches: {
                fhirResource: [
                    () => {
                        if (drop) {
                            drop = false;
                            void m.destroy();
                        }
                        return undefined;
                    },
                ],
            },
        });
        await m.init();
        await add(m, "review.sp", [sp()]);

        drop = true;
        const asked = m.revision();
        // The answer of the index it was asked of — which is gone by the time it is given.
        expect((await m.getSearchParametersForResource("Patient")).map((p) => p.url)).toEqual([SP]);
        expect(m.revision()).toBeGreaterThan(asked);

        const second = { ...sp(), id: "review-family", url: `${SP}-family`, code: "family" };
        await add(m, "review.sp2", [second]);
        expect((await m.getSearchParametersForResource("Patient")).map((p) => p.url)).toEqual([second.url, SP]);
        await m.destroy();
    });

    test("a package being added: who asks meanwhile waits for it instead of finding no index", async () => {
        const m = CanonicalManager({ packages: [], workingDir: dir() });
        await m.init();
        await add(m, "review.a", [sd(A)]);
        const before = m.revision();
        const folder = await localPackage("review.z", [sd(Z)]);

        const adding = m.addLocalPackage({ name: "review.z", version: "1.0.0", path: folder });
        // The index is dropped and being built again from here.
        while (m.revision() === before) await new Promise((r) => setTimeout(r, 0));
        const [a, z, list, packages] = await Promise.all([
            m.resolveEntry(A),
            m.resolveEntry(Z),
            m.searchEntries({ url: Z }),
            m.packages(),
        ]);
        await adding;
        expect([a.url, z.url, list.length, packages.length]).toEqual([A, Z, 1, 2]);
        await m.destroy();
    });

    test("a build that fails leaves nothing behind: the packages before it are there, once", async () => {
        let broken = true;
        const m = CanonicalManager({
            packages: [],
            workingDir: dir(),
            patches: {
                packageJson: [
                    (pkg) => {
                        if (broken && pkg.name === "review.z") throw new Error("broken manifest");
                        return undefined;
                    },
                ],
            },
        });
        await m.init();
        await add(m, "review.a", [sd(A)]);
        const before = m.revision();

        const failure = await caught(add(m, "review.z", [sd(Z)]));
        expect(failure).toBeInstanceOf(Error);
        // What was there is there again, under another revision; the package that failed is not.
        expect(m.revision()).toBeGreaterThan(before);
        expect((await m.searchEntries({ url: A })).length).toBe(1);
        expect(await m.packages()).toEqual([{ name: "review.a", version: "1.0.0" }]);
        expect(isFcmError(await caught(m.resolveEntry(Z)), "NOT_FOUND")).toBe(true);

        // The same package, now good: the half-built index of the failure is not under it.
        broken = false;
        await add(m, "review.z", [sd(Z)]);
        expect((await m.searchEntries({ url: A })).length).toBe(1);
        expect((await m.searchEntries({ url: Z })).length).toBe(1);
        expect((await m.searchEntries({})).length).toBe(2);
        await m.destroy();
    });

    test("a chain: a revision that is not a count, or a sum past the exact integers, is an error", async () => {
        const part = (revision: () => number) =>
            createResolver({
                resolveEntry: async () => {
                    throw new Error("not asked");
                },
                read: async () => ({}) as never,
                revision,
            });
        for (const bad of [Number.NaN, 1.5, -1, Number.POSITIVE_INFINITY]) {
            const chain = chainManagers(
                part(() => bad),
                createMemoryManager([]),
            );
            expect(() => chain.revision()).toThrow("whole number");
        }
        // 2^53 - 1 and 1, then 2^53 - 1 and 2: two states one float could not tell apart.
        let second = 1;
        const chain = chainManagers(
            part(() => Number.MAX_SAFE_INTEGER),
            part(() => second),
        );
        expect(() => chain.revision()).toThrow("exact integers");
        second = 2;
        expect(() => chain.revision()).toThrow("exact integers");
        expect(
            chainManagers(
                part(() => 3),
                part(() => 4),
            ).revision(),
        ).toBe(7);
    });
});
