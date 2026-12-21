import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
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
        // The index in place was never taken away: the same revision, the same packages; the
        // package that failed is not there.
        expect(m.revision()).toBe(before);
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

// Review of 34a1a79: a change that fails changes nothing — not the index, not its files.

const tarOf = (files: Record<string, string>): Uint8Array => {
    const enc = new TextEncoder();
    const blocks: Uint8Array[] = [];
    for (const [name, text] of Object.entries(files)) {
        const data = enc.encode(text);
        const header = new Uint8Array(512);
        header.set(enc.encode(name), 0);
        header.set(enc.encode("0000644\0"), 100);
        header.set(enc.encode("0000000\0"), 108);
        header.set(enc.encode("0000000\0"), 116);
        header.set(enc.encode(`${data.length.toString(8).padStart(11, "0")}\0`), 124);
        header.set(enc.encode("00000000000\0"), 136);
        header.set(enc.encode("        "), 148);
        header[156] = "0".charCodeAt(0);
        header.set(enc.encode("ustar\0"), 257);
        header.set(enc.encode("00"), 263);
        let sum = 0;
        for (const b of header) sum += b;
        header.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
        blocks.push(header, data, new Uint8Array((512 - (data.length % 512)) % 512));
    }
    blocks.push(new Uint8Array(1024));
    const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
    let at = 0;
    for (const b of blocks) {
        out.set(b, at);
        at += b.length;
    }
    return out;
};

describe("review of revision(): a change that fails changes nothing", () => {
    const tmpRoot = path.join(process.cwd(), "tmp", "revision-whole-tests");
    let n = 0;
    const dir = () => path.join(tmpRoot, `wd-${++n}`);
    const archive = async (file: string, name: string, url: string, manifest = true): Promise<string> => {
        const id = String(url.split("/").pop());
        const filename = `StructureDefinition-${id}.json`;
        const at = path.join(tmpRoot, file);
        await fs.writeFile(
            at,
            gzipSync(
                tarOf({
                    ...(manifest ? { "package/package.json": JSON.stringify({ name, version: "1.0.0" }) } : {}),
                    "package/.index.json": JSON.stringify({
                        "index-version": 1,
                        files: [{ filename, resourceType: "StructureDefinition", id, url, version: "1.0.0" }],
                    }),
                    [`package/${filename}`]: JSON.stringify(sd(url)),
                }),
            ),
        );
        return at;
    };
    const folder = async (name: string, url: string): Promise<string> => {
        const at = path.join(tmpRoot, name);
        const id = String(url.split("/").pop());
        const filename = `StructureDefinition-${id}.json`;
        await fs.rm(at, { recursive: true, force: true });
        await fs.mkdir(at, { recursive: true });
        await fs.writeFile(path.join(at, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
        await fs.writeFile(
            path.join(at, ".index.json"),
            JSON.stringify({
                "index-version": 1,
                files: [{ filename, resourceType: "StructureDefinition", id, url, version: "1.0.0" }],
            }),
        );
        await fs.writeFile(path.join(at, filename), JSON.stringify(sd(url)));
        return at;
    };
    // A patch that is the same for the same input: it refuses one package, always.
    const refusing = (name: string) => ({
        packageJson: [
            (pkg: { name: string }) => {
                if (pkg.name === name) throw new Error(`refused: ${name}`);
                return undefined;
            },
        ],
    });

    beforeAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(tmpRoot, { recursive: true });
    });
    afterAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    });

    test("an archive that is refused: the manager is as it was — ready, its files, its revision — and builds again", async () => {
        const wd = dir();
        const m = CanonicalManager({ packages: [], workingDir: wd, patches: refusing("whole.z") });
        await m.init();
        await m.addTgzPackage({ archivePath: await archive("a.tgz", "whole.a", A) });
        const before = m.revision();
        const report = m.report();

        const failure = await caught(m.addTgzPackage({ archivePath: await archive("z.tgz", "whole.z", Z) }));
        // The error of the change itself, the refusal of the patch as its cause.
        expect((failure as Error).message).toStartWith("Cannot read the package at");
        expect(String(((failure as Error).cause as Error | undefined)?.message)).toContain("refused: whole.z");
        expect(m.revision()).toBe(before);
        expect(m.report()).toEqual(report);
        expect(await m.packages()).toEqual([{ name: "whole.a", version: "1.0.0" }]);
        expect(((await m.resolve(A)) as { url?: string }).url).toBe(A);
        expect(isFcmError(await caught(m.resolveEntry(Z)), "NOT_FOUND")).toBe(true);

        // Built from nothing again over the same packages: the refused archive left no file in
        // the folder of the index that was in place.
        await m.destroy();
        await m.init();
        expect(await m.packages()).toEqual([{ name: "whole.a", version: "1.0.0" }]);
        // Another manager over the same working directory, the same packages: the same.
        const again = CanonicalManager({ packages: [], workingDir: wd, patches: refusing("whole.z") });
        await again.init();
        await again.addTgzPackage({ archivePath: path.join(tmpRoot, "a.tgz") });
        expect(((await again.resolve(A)) as { url?: string }).url).toBe(A);
    });

    test("a local package whose folder broke, added again: the one indexed before stays, and is read", async () => {
        const m = CanonicalManager({ packages: [], workingDir: dir() });
        await m.init();
        const at = await folder("whole.local", A);
        await m.addLocalPackage({ name: "whole.local", version: "1.0.0", path: at });
        const before = m.revision();

        await fs.writeFile(path.join(at, "package.json"), "{ not json");
        const failure = await caught(m.addLocalPackage({ name: "whole.local", version: "1.0.0", path: at }));
        expect(failure).toBeInstanceOf(Error);
        expect(m.revision()).toBe(before);
        expect(await m.packages()).toEqual([{ name: "whole.local", version: "1.0.0" }]);
        expect(((await m.resolve(A)) as { url?: string }).url).toBe(A);
    });

    test("dropCache under an index in place does not take its files away", async () => {
        const m = CanonicalManager({
            packages: [],
            workingDir: dir(),
            dropCache: true,
            patches: refusing("whole.z"),
        });
        await m.init();
        await m.addTgzPackage({ archivePath: await archive("drop-a.tgz", "whole.a", A) });
        await caught(m.addTgzPackage({ archivePath: await archive("drop-z.tgz", "whole.z", Z) }));
        expect(((await m.resolve(A)) as { url?: string }).url).toBe(A);
    });

    test("an archive is named by its own manifest; without one it is not a package", async () => {
        const m = CanonicalManager({ packages: [], workingDir: dir() });
        await m.init();
        const before = m.revision();
        const bare = await caught(m.addTgzPackage({ archivePath: await archive("bare.tgz", "whole.a", A, false) }));
        expect(isFcmError(bare, "INSTALL_FAILED")).toBe(true);
        expect((bare as Error).message).toStartWith("Not a package archive");
        expect(m.revision()).toBe(before);
        expect(await m.addTgzPackage({ archivePath: await archive("named.tgz", "whole.named", A) })).toEqual({
            name: "whole.named",
            version: "1.0.0",
        });
    });

    test("an archive replaced under the same path and added again is another package set", async () => {
        const m = CanonicalManager({ packages: [], workingDir: dir() });
        await m.init();
        const at = await archive("same.tgz", "whole.same", A);
        await m.addTgzPackage({ archivePath: at });
        const first = m.revision();
        // The same bytes again: the same set — its record is loaded, nothing is installed.
        await m.addTgzPackage({ archivePath: at });
        expect(((await m.resolve(A)) as { url?: string }).url).toBe(A);

        await archive("same.tgz", "whole.same", Z);
        await m.addTgzPackage({ archivePath: at });
        expect(m.revision()).toBeGreaterThan(first);
        expect(((await m.resolve(Z)) as { url?: string }).url).toBe(Z);
        expect(isFcmError(await caught(m.resolveEntry(A)), "NOT_FOUND")).toBe(true);
    });

    test("an archive replaced by one that is refused: the manager still knows the archive it added", async () => {
        const m = CanonicalManager({ packages: [], workingDir: dir(), patches: refusing("whole.bad") });
        await m.init();
        const at = await archive("known.tgz", "whole.known", A);
        await m.addTgzPackage({ archivePath: at });

        await archive("known.tgz", "whole.bad", Z);
        expect(await caught(m.addTgzPackage({ archivePath: at }))).toBeInstanceOf(Error);
        // What the manager says of its packages is what it said before.
        expect(Object.values(await m.init())).toEqual([{ name: "whole.known", version: "1.0.0" }]);
        // Built from nothing again: the set is the one before the change that failed, bytes
        // and all — its record is found, the refused archive is not installed.
        await m.destroy();
        await m.init();
        expect(await m.packages()).toEqual([{ name: "whole.known", version: "1.0.0" }]);
        expect(((await m.resolve(A)) as { url?: string }).url).toBe(A);
    });

    test("the ids init() and addPackages() answer are copies — installed and in memory", async () => {
        const m = CanonicalManager({ packages: [], workingDir: dir() });
        await m.init();
        await m.addTgzPackage({ archivePath: await archive("ids.tgz", "whole.ids", A) });
        const revision = m.revision();
        for (const id of Object.values(await m.init())) id.name = "changed";
        for (const id of Object.values(await m.addPackages())) id.version = "9.9.9";
        expect(Object.values(await m.init())).toEqual([{ name: "whole.ids", version: "1.0.0" }]);
        expect((await m.resolveEntry(A)).package).toEqual({ name: "whole.ids", version: "1.0.0" });
        expect(m.revision()).toBe(revision);

        const memory = createMemoryManager({ packages: [{ name: "whole.mem", version: "1.0.0", resources: [sd(A)] }] });
        for (const id of Object.values(await memory.init())) id.name = "changed";
        expect((await memory.resolveEntry(A)).package).toEqual({ name: "whole.mem", version: "1.0.0" });
        expect(await memory.packages()).toEqual([{ name: "whole.mem", version: "1.0.0" }]);
    });

    test("init, destroy and flushCache are changes like the others: one at a time", async () => {
        const m = CanonicalManager({ packages: [], workingDir: dir() });
        // Two at once build one index.
        await Promise.all([m.init(), m.init()]);
        expect(m.revision()).toBe(1);

        // A flush asked while a package is being added waits for it: the install is not cut.
        const adding = m.addTgzPackage({ archivePath: await archive("queue.tgz", "whole.queue", A) });
        const flushing = m.flushCache();
        expect(await adding).toEqual({ name: "whole.queue", version: "1.0.0" });
        await flushing;
        expect(isFcmError(await caught(m.packages()), "NOT_INITIALIZED")).toBe(true);
        await m.init();
        expect(((await m.resolve(A)) as { url?: string }).url).toBe(A);

        // A question asked while the manager is dropped and built again is answered by the new one.
        const dropping = m.destroy();
        const building = m.init();
        const asked = m.resolveEntry(A);
        await Promise.all([dropping, building]);
        expect((await asked).url).toBe(A);
    });
});
