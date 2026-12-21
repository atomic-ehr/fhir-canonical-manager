import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, writeFileSync } from "node:fs";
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
        // The same bytes again: the same set — the index in place is the index over it.
        await m.addTgzPackage({ archivePath: at });
        expect(m.revision()).toBe(first);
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

    // Review of 9eb2b7d: what is installed under a cache key is the bytes the key names.
    const E = "http://example.org/fhir/StructureDefinition/ReviewE";
    const titled = async (file: string, title: string, bad = false): Promise<string> => {
        const at = path.join(tmpRoot, file);
        await fs.mkdir(path.dirname(at), { recursive: true });
        await fs.writeFile(
            at,
            gzipSync(
                tarOf({
                    "package/package.json": JSON.stringify({
                        name: "whole.titled",
                        version: "1.0.0",
                        ...(bad ? { bad: true } : {}),
                    }),
                    "package/.index.json": JSON.stringify({
                        "index-version": 1,
                        files: [
                            {
                                filename: "StructureDefinition-ReviewA.json",
                                resourceType: "StructureDefinition",
                                id: "ReviewA",
                                url: A,
                                version: "1.0.0",
                            },
                        ],
                    }),
                    "package/StructureDefinition-ReviewA.json": JSON.stringify({ ...sd(A), title }),
                }),
            ),
        );
        return at;
    };
    // The same for the same input: it refuses a manifest that says `bad`.
    const refusingBad = {
        packageJson: [
            (_pkg: unknown, json: Record<string, unknown>) => {
                if (json.bad) throw new Error("bad");
                return undefined;
            },
        ],
    };
    const titleOf = async (m: ReturnType<typeof CanonicalManager>) =>
        ((await m.resolve(A)) as { title?: string }).title;

    test("an archive replaced by one that is refused, then a package added again: nothing is installed over the index in place", async () => {
        const m = CanonicalManager({ packages: [], workingDir: dir(), dropCache: true, patches: refusingBad });
        await m.init();
        const at = await titled("refused/a.tgz", "OLD");
        await m.addTgzPackage({ archivePath: at });
        const local = await folder("whole.b", Z);
        await m.addLocalPackage({ name: "whole.b", version: "1.0.0", path: local });
        const before = m.revision();

        await titled("refused/a.tgz", "NEW", true);
        expect(await caught(m.addTgzPackage({ archivePath: at }))).toBeInstanceOf(Error);
        // The same folder again: the same list, the same bytes — the index in place is the
        // index over them, and nothing is built.
        await m.addLocalPackage({ name: "whole.b", version: "1.0.0", path: local });
        expect(m.revision()).toBe(before);
        expect(await titleOf(m)).toBe("OLD");
    });

    test("an archive replaced and not added again: what is built next installs the bytes that were added", async () => {
        const wd = dir();
        const m = CanonicalManager({ packages: [], workingDir: wd });
        await m.init();
        const at = await titled("replaced/a.tgz", "OLD");
        const old = await fs.readFile(at);
        await m.addTgzPackage({ archivePath: at });
        await titled("replaced/a.tgz", "NEW");
        const local = await folder("whole.c", Z);
        await m.addLocalPackage({ name: "whole.c", version: "1.0.0", path: local });
        expect(await titleOf(m)).toBe("OLD");

        // Another manager over the same working directory and the first bytes: the record
        // kept under their key is the index over them.
        await fs.writeFile(at, old);
        const again = CanonicalManager({ packages: [], workingDir: wd });
        await again.init();
        await again.addTgzPackage({ archivePath: at });
        await again.addLocalPackage({ name: "whole.c", version: "1.0.0", path: local });
        expect(await titleOf(again)).toBe("OLD");
    });

    test("a path to an archive in the list of packages is an archive added: named by its manifest, its bytes in the cache key", async () => {
        const wd = dir();
        const at = await titled("listed/a.tgz", "OLD");
        const m = CanonicalManager({ packages: [at], workingDir: wd });
        expect(Object.values(await m.init())).toEqual([{ name: "whole.titled", version: "1.0.0" }]);
        expect(await titleOf(m)).toBe("OLD");

        await titled("listed/a.tgz", "NEW");
        const again = CanonicalManager({ packages: [at], workingDir: wd });
        await again.init();
        expect(await titleOf(again)).toBe("NEW");
        // The first manager is over the bytes it was built on.
        expect(await titleOf(m)).toBe("OLD");
    });

    test("an init that fails over an archive in the list forgets the archive: replaced and built again, it is the new one", async () => {
        const at = await titled("init/a.tgz", "NEW", true);
        const m = CanonicalManager({ packages: [at], workingDir: dir(), patches: refusingBad });
        expect(await caught(m.init())).toBeInstanceOf(Error);
        expect(m.revision()).toBe(0);
        await titled("init/a.tgz", "OLD");
        await m.init();
        expect(await titleOf(m)).toBe("OLD");
    });

    test("the copy kept of an archive is changed or gone: taken again from the path while that is the same bytes, else the archive has to be added again", async () => {
        const wd = dir();
        const keptDir = path.join(wd, "archives");
        const m = CanonicalManager({ packages: [], workingDir: wd });
        await m.init();
        const at = await titled("kept/a.tgz", "OLD");
        await m.addTgzPackage({ archivePath: at });

        // The copy was written over: the file at the path is still the bytes added.
        for (const file of await fs.readdir(keptDir)) await fs.writeFile(path.join(keptDir, file), "not the archive");
        await m.addLocalPackage({ name: "whole.d", version: "1.0.0", path: await folder("whole.d", Z) });
        expect(await titleOf(m)).toBe("OLD");

        // The copy is gone and the path holds other bytes: nothing says what was added.
        await fs.rm(keptDir, { recursive: true, force: true });
        await titled("kept/a.tgz", "NEW");
        const before = m.revision();
        const failure = await caught(
            m.addLocalPackage({ name: "whole.e", version: "1.0.0", path: await folder("whole.e", E) }),
        );
        expect(isFcmError(failure, "INSTALL_FAILED")).toBe(true);
        expect((failure as Error).message).toContain("add the archive again");
        expect(m.revision()).toBe(before);
        expect(await titleOf(m)).toBe("OLD");
        expect(isFcmError(await caught(m.resolveEntry(E)), "NOT_FOUND")).toBe(true);
    });

    // Review of ecccf49: a local folder, an archive named again, a dependency by path, a
    // working directory with a space.
    const titledFolder = async (name: string, title: string): Promise<{ at: string; write: (t: string) => void }> => {
        const at = await folder(name, Z);
        const file = path.join(at, "StructureDefinition-ReviewZ.json");
        const write = (t: string) => writeFileSync(file, JSON.stringify({ ...sd(Z), title: t }));
        write(title);
        return { at, write };
    };
    const titleOfZ = async (m: ReturnType<typeof CanonicalManager>) =>
        ((await m.resolve(Z)) as { title?: string }).title;

    test("a local folder changed while it is being added: what is installed is the copy the cache key names", async () => {
        const wd = dir();
        const local = await titledFolder("whole.race", "OLD");
        const at = await titled("race/a.tgz", "OLD");
        const config = { name: "whole.race", version: "1.0.0", path: local.at };
        const m = CanonicalManager({ packages: [], workingDir: wd });
        await m.init();
        await m.addTgzPackage({ archivePath: at });

        // The folder of the new list of packages appears after the local folder was read and
        // before it is installed (the archive is installed first): the folder is edited then.
        const isRecord = (name: string) => /^[0-9a-f]{64}$/.test(name);
        const before = new Set(readdirSync(wd).filter(isRecord));
        let hit = 0;
        const watch = setInterval(() => {
            if (hit === 0 && readdirSync(wd).some((name) => isRecord(name) && !before.has(name))) {
                local.write("NEW");
                hit += 1;
            }
        }, 1);
        try {
            await m.addLocalPackage(config);
        } finally {
            clearInterval(watch);
        }
        expect(hit).toBe(1);
        expect(await titleOfZ(m)).toBe("OLD");

        // The folder as it was again: another manager over the same working directory finds the
        // record of those files, and it is those files.
        local.write("OLD");
        const again = CanonicalManager({ packages: [], workingDir: wd });
        await again.init();
        await again.addTgzPackage({ archivePath: at });
        await again.addLocalPackage(config);
        expect(await titleOfZ(again)).toBe("OLD");

        // Edited and added again, it is another package set.
        local.write("NEW");
        const revision = again.revision();
        await again.addLocalPackage(config);
        expect(again.revision()).toBeGreaterThan(revision);
        expect(await titleOfZ(again)).toBe("NEW");
    });

    test("the copy kept of a local folder was changed by hand: it is not trusted, the folder is copied again", async () => {
        const wd = dir();
        const local = await titledFolder("whole.kept", "OLD");
        const config = { name: "whole.kept", version: "1.0.0", path: local.at };
        const m = CanonicalManager({ packages: [], workingDir: wd });
        await m.init();
        await m.addLocalPackage(config);

        const locals = path.join(wd, "locals");
        const copies = await fs.readdir(locals);
        expect(copies).toHaveLength(1);
        await fs.writeFile(
            path.join(locals, String(copies[0]), "StructureDefinition-ReviewZ.json"),
            JSON.stringify({ ...sd(Z), title: "TAMPERED" }),
        );
        // Built from nothing, nothing on disk loaded: the folder is read and installed again.
        const again = CanonicalManager({ packages: [], workingDir: wd, dropCache: true });
        await again.init();
        await again.addLocalPackage(config);
        expect(await titleOfZ(again)).toBe("OLD");
    });

    test("addPackages of an archive already in the list reads it again, as addTgzPackage does", async () => {
        const at = await titled("again/a.tgz", "OLD");
        const m = CanonicalManager({ packages: [at], workingDir: dir() });
        await m.init();
        expect(await titleOf(m)).toBe("OLD");
        const before = m.revision();
        // The same bytes: nothing is built.
        await m.addPackages(at);
        expect(m.revision()).toBe(before);

        await titled("again/a.tgz", "NEW");
        await m.addPackages(at);
        expect(m.revision()).toBeGreaterThan(before);
        expect(await titleOf(m)).toBe("NEW");

        // Named again and gone: an error, and the archive added stays.
        await fs.rm(at);
        const after = m.revision();
        expect(isFcmError(await caught(m.addPackages(at)), "INSTALL_FAILED")).toBe(true);
        expect(m.revision()).toBe(after);
        expect(await titleOf(m)).toBe("NEW");
    });

    test("a dependency of a local package is a package of the registry: a path is refused", async () => {
        const m = CanonicalManager({ packages: [], workingDir: dir() });
        await m.init();
        const before = m.revision();
        const at = await titled("dep/a.tgz", "OLD");
        const local = await folder("whole.dep", Z);
        for (const dependency of [at, "./dep/a.tgz", " ../a.tgz"]) {
            const failure = await caught(
                m.addLocalPackage({ name: "whole.dep", version: "1.0.0", path: local, dependencies: [dependency] }),
            );
            expect(isFcmError(failure, "INVALID_PACKAGE_REF")).toBe(true);
            expect((failure as Error).message).toContain("addTgzPackage");
        }
        expect(m.revision()).toBe(before);
        expect(isFcmError(await caught(m.resolveEntry(Z)), "NOT_FOUND")).toBe(true);
    });

    test("a working directory with a space in its name: an archive and a local folder are installed", async () => {
        const wd = path.join(tmpRoot, "with a space", "wd");
        const m = CanonicalManager({ packages: [], workingDir: wd });
        await m.init();
        await m.addTgzPackage({ archivePath: await titled("space/a.tgz", "OLD") });
        await m.addLocalPackage({ name: "whole.space", version: "1.0.0", path: await folder("whole.space", Z) });
        expect(await titleOf(m)).toBe("OLD");
        expect((await m.resolveEntry(Z)).package?.name).toBe("whole.space");
    });
});
