import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import {
    CanonicalManager,
    chainManagers,
    createMemoryManager,
    createResolver,
    createXverResolver,
    isFcmError,
} from "../../src";
import { tarOf } from "../utils";

// prune() (FHIR-113): a working directory keeps a record for every package list it ever had,
// and the copies of archives and local folders of every one of them. prune() removes what the
// manager does not name, says what it removed, and changes no answer.

const A = "http://example.org/fhir/StructureDefinition/PruneA";
const B = "http://example.org/fhir/StructureDefinition/PruneB";
const sd = (url: string, title?: string) => ({
    resourceType: "StructureDefinition",
    id: url.split("/").pop(),
    url,
    version: "1.0.0",
    ...(title ? { title } : {}),
});
const caught = (p: Promise<unknown>): Promise<unknown> =>
    p.then(
        () => undefined,
        (e) => e,
    );

describe("prune()", () => {
    const tmpRoot = path.join(process.cwd(), "tmp", "prune-tests");
    let n = 0;
    const dir = () => path.join(tmpRoot, `wd-${++n}`);
    const filesOf = (url: string, title?: string): Record<string, string> => {
        const id = String(url.split("/").pop());
        const filename = `StructureDefinition-${id}.json`;
        return {
            ".index.json": JSON.stringify({
                "index-version": 1,
                files: [{ filename, resourceType: "StructureDefinition", id, url, version: "1.0.0" }],
            }),
            [filename]: JSON.stringify(sd(url, title)),
        };
    };
    const folder = async (name: string, url: string, title?: string): Promise<string> => {
        const at = path.join(tmpRoot, name);
        await fs.rm(at, { recursive: true, force: true });
        await fs.mkdir(at, { recursive: true });
        // The package is named by its manifest: prune.a holds A, prune.b holds B.
        const manifest = { name: url === A ? "prune.a" : "prune.b", version: "1.0.0" };
        await fs.writeFile(path.join(at, "package.json"), JSON.stringify(manifest));
        for (const [file, content] of Object.entries(filesOf(url, title))) {
            await fs.writeFile(path.join(at, file), content);
        }
        return at;
    };
    const archive = async (file: string, name: string, url: string, title?: string): Promise<string> => {
        const at = path.join(tmpRoot, file);
        const files: Record<string, string> = { "package/package.json": JSON.stringify({ name, version: "1.0.0" }) };
        for (const [inside, content] of Object.entries(filesOf(url, title))) files[`package/${inside}`] = content;
        await fs.writeFile(at, gzipSync(tarOf(files)));
        return at;
    };
    const records = (wd: string): string[] =>
        readdirSync(wd)
            .filter((name) => /^[a-f0-9]{64}$/.test(name))
            .sort();
    const inside = (wd: string, sub: string): string[] =>
        existsSync(path.join(wd, sub)) ? readdirSync(path.join(wd, sub)).sort() : [];

    beforeAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(tmpRoot, { recursive: true });
    });
    afterAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    });

    test("the records of earlier package lists are removed, the one in place stays, and it says which", async () => {
        const wd = dir();
        const m = CanonicalManager({ packages: [], workingDir: wd });
        await m.init();
        await m.addLocalPackage({ name: "prune.a", version: "1.0.0", path: await folder("rec-a", A) });
        await m.addLocalPackage({ name: "prune.b", version: "1.0.0", path: await folder("rec-b", B) });
        const before = records(wd);
        // The empty list, the list with a, the list with a and b.
        expect(before).toHaveLength(3);
        const revision = m.revision();
        const answer = await m.resolve(A);
        // A line of somebody's own, right under a record that is going to be removed.
        const listed = readFileSync(path.join(wd, "README.md"), "utf-8");
        expect(listed).toContain("    - _no packages_\n");
        await fs.writeFile(
            path.join(wd, "README.md"),
            listed.replace("    - _no packages_\n", "    - _no packages_\nA note of mine\n"),
        );

        const removed = await m.prune();

        const after = records(wd);
        expect(after).toHaveLength(1);
        expect(removed).toEqual(
            before
                .filter((key) => key !== after[0])
                .map((key) => path.join(wd, key))
                .sort(),
        );
        for (const gone of removed) expect(existsSync(gone)).toBe(false);
        // The answers are the same and nothing was rebuilt.
        expect(m.revision()).toBe(revision);
        expect(await m.resolve(A)).toEqual(answer);
        expect((await m.resolveEntry(B)).package).toEqual({ name: "prune.b", version: "1.0.0" });
        // The README of the directory lists the record that is there, with its packages.
        const readme = readFileSync(path.join(wd, "README.md"), "utf-8");
        expect(readme).toContain(`\`${after[0]}\``);
        for (const gone of removed) expect(readme).not.toContain(path.basename(gone));
        expect(readme).toContain("# FHIR Canonical Manager Cache");
        expect(readme).toContain("A note of mine\n");
        expect(readme).not.toContain("_no packages_");
        expect(readme.match(/^ {4}- /gm)).toEqual(["    - ", "    - "]);
        expect(readme).toContain("    - prune.a@1.0.0\n    - prune.b@1.0.0\n");
        // Nothing left to remove.
        expect(await m.prune()).toEqual([]);
        // A manager made anew over the directory finds the record and installs nothing.
        const again = CanonicalManager({ packages: [], workingDir: wd });
        await again.init();
        await again.addLocalPackage({ name: "prune.a", version: "1.0.0", path: path.join(tmpRoot, "rec-a") });
        await again.addLocalPackage({ name: "prune.b", version: "1.0.0", path: path.join(tmpRoot, "rec-b") });
        expect(records(wd)).toContain(after[0] as string);
    });

    test("a copy of a local folder that was replaced is removed, the one of the list stays", async () => {
        const wd = dir();
        const m = CanonicalManager({ packages: [], workingDir: wd });
        await m.init();
        await m.addLocalPackage({ name: "prune.a", version: "1.0.0", path: await folder("loc-a", A, "first") });
        const first = inside(wd, "locals");
        expect(first).toHaveLength(1);
        await m.addLocalPackage({ name: "prune.a", version: "1.0.0", path: await folder("loc-a", A, "second") });
        expect(inside(wd, "locals")).toHaveLength(2);

        const removed = await m.prune();

        expect(removed).toContain(path.join(wd, "locals", first[0] as string));
        expect(inside(wd, "locals")).toHaveLength(1);
        expect(inside(wd, "locals")).not.toContain(first[0] as string);
        expect(((await m.resolve(A)) as { title?: string }).title).toBe("second");
        // The next build works on what was left.
        await m.addLocalPackage({ name: "prune.b", version: "1.0.0", path: await folder("loc-b", B) });
        expect(((await m.resolve(A)) as { title?: string }).title).toBe("second");
        expect((await m.resolveEntry(B)).package?.name).toBe("prune.b");
    });

    test("a copy of an archive that was replaced is removed, the one of the list stays and the next build uses it", async () => {
        const wd = dir();
        const m = CanonicalManager({ packages: [], workingDir: wd });
        await m.init();
        const at = await archive("arc-a.tgz", "prune.a", A, "first");
        await m.addTgzPackage({ archivePath: at });
        const first = inside(wd, "archives");
        expect(first).toHaveLength(1);
        await archive("arc-a.tgz", "prune.a", A, "second");
        await m.addTgzPackage({ archivePath: at });
        expect(inside(wd, "archives")).toHaveLength(2);
        // A file a build left half-written.
        await fs.writeFile(path.join(wd, "archives", "abc.tgz.1.2.tmp"), "half");

        const removed = await m.prune();

        expect(removed).toContain(path.join(wd, "archives", first[0] as string));
        expect(removed).toContain(path.join(wd, "archives", "abc.tgz.1.2.tmp"));
        const left = inside(wd, "archives");
        expect(left).toHaveLength(1);
        expect(left).not.toContain(first[0] as string);
        // The archive at its own path is not the manager's to remove.
        expect(existsSync(at)).toBe(true);
        // The file at the path goes away: the next build installs the copy that was kept.
        await fs.rm(at);
        await m.addLocalPackage({ name: "prune.b", version: "1.0.0", path: await folder("arc-b", B) });
        expect(((await m.resolve(A)) as { title?: string }).title).toBe("second");
    });

    test("a fetched archive of the list stays, one that is not of the list is removed", async () => {
        const wd = dir();
        const bytes = gzipSync(
            tarOf({
                "package/package.json": JSON.stringify({
                    name: "prune.fetched",
                    version: "1.0.0",
                    fhirVersions: ["4.0.1"],
                }),
                ...Object.fromEntries(
                    Object.entries(filesOf(A)).map(([file, content]) => [`package/${file}`, content]),
                ),
            }),
        );
        const catalog = "https://catalog.test/packages";
        const fakeFetch = (async (input: string | URL | Request) => {
            const url = String(input instanceof Request ? input.url : input);
            if (url.startsWith(`${catalog}/catalog?canonical=`)) {
                return new Response(
                    JSON.stringify([
                        {
                            name: "prune.fetched",
                            version: "1.0.0",
                            fhirVersion: "4.0.1",
                            url: "https://cdn.test/f.tgz",
                        },
                    ]),
                    { status: 200 },
                );
            }
            return url === "https://cdn.test/f.tgz"
                ? new Response(bytes, { status: 200 })
                : new Response("no", { status: 404 });
        }) as typeof globalThis.fetch;
        const m = CanonicalManager({
            packages: [],
            workingDir: wd,
            resolveMissing: { catalog, fhirVersion: "4.0.1", fetch: fakeFetch },
        });
        await m.init();
        expect((await m.resolveEntry(A)).package).toEqual({ name: "prune.fetched", version: "1.0.0" });
        const fetched = inside(wd, "resolve-missing");
        expect(fetched).toHaveLength(1);
        await fs.writeFile(path.join(wd, "resolve-missing", "old.pkg-0.9.0-0123456789abcdef.tgz"), "of an earlier run");

        const removed = await m.prune();

        expect(removed).toContain(path.join(wd, "resolve-missing", "old.pkg-0.9.0-0123456789abcdef.tgz"));
        expect(inside(wd, "resolve-missing")).toEqual(fetched);
        expect(inside(wd, "archives")).toHaveLength(1);
        await m.addLocalPackage({ name: "prune.b", version: "1.0.0", path: await folder("fetch-b", B) });
        expect((await m.resolveEntry(A)).package?.name).toBe("prune.fetched");
    });

    test("what is not the cache's stays: other files and folders of the directory", async () => {
        const wd = dir();
        const m = CanonicalManager({ packages: [], workingDir: wd });
        await m.init();
        await m.addLocalPackage({ name: "prune.a", version: "1.0.0", path: await folder("own-a", A) });
        await fs.writeFile(path.join(wd, "notes.txt"), "mine");
        await fs.mkdir(path.join(wd, "mine"));
        await fs.writeFile(path.join(wd, "mine", "x"), "x");
        // 64 characters, but not a key: a file, and a name that is not hex.
        await fs.writeFile(path.join(wd, "a".repeat(64)), "a file");
        await fs.mkdir(path.join(wd, "z".repeat(64)));

        const removed = await m.prune();

        expect(removed).toHaveLength(1);
        expect(readFileSync(path.join(wd, "notes.txt"), "utf-8")).toBe("mine");
        expect(readFileSync(path.join(wd, "mine", "x"), "utf-8")).toBe("x");
        expect(readFileSync(path.join(wd, "a".repeat(64)), "utf-8")).toBe("a file");
        expect(existsSync(path.join(wd, "z".repeat(64)))).toBe(true);
    });

    test("a manager that is not initialized has nothing to name: NOT_INITIALIZED, and nothing is removed", async () => {
        const wd = dir();
        const first = CanonicalManager({ packages: [], workingDir: wd });
        await first.init();
        await first.addLocalPackage({ name: "prune.a", version: "1.0.0", path: await folder("ni-a", A) });
        const before = records(wd);

        const fresh = CanonicalManager({ packages: [], workingDir: wd });
        expect(isFcmError(await caught(fresh.prune()), "NOT_INITIALIZED")).toBe(true);
        await first.destroy();
        expect(isFcmError(await caught(first.prune()), "NOT_INITIALIZED")).toBe(true);
        expect(records(wd)).toEqual(before);
        expect(inside(wd, "locals")).toHaveLength(1);
    });

    test("it waits for the change before it: the record of a package being added is not removed", async () => {
        const wd = dir();
        const m = CanonicalManager({ packages: [], workingDir: wd });
        await m.init();
        const at = await folder("queue-a", A);
        const adding = m.addLocalPackage({ name: "prune.a", version: "1.0.0", path: at });
        const pruning = m.prune();
        const [, removed] = await Promise.all([adding, pruning]);
        // The record of the empty list went; the one of the list with the package is in place.
        expect(removed).toHaveLength(1);
        expect(records(wd)).toHaveLength(1);
        expect((await m.resolve(A)).url).toBe(A);
        const reader = CanonicalManager({ packages: [], workingDir: wd });
        await reader.init();
        await reader.addLocalPackage({ name: "prune.a", version: "1.0.0", path: at });
        expect(records(wd)).toHaveLength(2);
    });

    test("two managers over one directory: the other one loses its record, and builds it again when asked to", async () => {
        const wd = dir();
        const one = CanonicalManager({ packages: [], workingDir: wd });
        const other = CanonicalManager({ packages: [], workingDir: wd });
        await one.init();
        await other.init();
        await one.addLocalPackage({ name: "prune.a", version: "1.0.0", path: await folder("two-a", A) });
        await other.addLocalPackage({ name: "prune.b", version: "1.0.0", path: await folder("two-b", B) });
        expect(records(wd)).toHaveLength(3);

        const removed = await one.prune();

        expect(removed.filter((p) => path.dirname(p) === wd)).toHaveLength(2);
        expect((await one.resolve(A)).url).toBe(A);
        // The other manager still has its index, and the files under it are gone.
        const failure = await caught(other.resolve(B));
        expect(isFcmError(failure, "READ_FAILED")).toBe(true);
        // It is whole again after it reads its packages again.
        await other.flushCache();
        await other.init();
        await other.addLocalPackage({ name: "prune.b", version: "1.0.0", path: path.join(tmpRoot, "two-b") });
        expect((await other.resolve(B)).url).toBe(B);
    });

    test("the directory is gone: nothing to remove", async () => {
        const wd = dir();
        const m = CanonicalManager({ packages: [], workingDir: wd });
        await m.init();
        await fs.rm(wd, { recursive: true, force: true });
        expect(await m.prune()).toEqual([]);
    });

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "what cannot be removed is an error that names it: CACHE_FAILED",
        async () => {
            const wd = dir();
            const m = CanonicalManager({ packages: [], workingDir: wd });
            await m.init();
            await m.addTgzPackage({ archivePath: await archive("fail-a.tgz", "prune.a", A) });
            const stray = path.join(wd, "archives", "stray.tgz");
            await fs.writeFile(stray, "stray");
            await fs.chmod(path.join(wd, "archives"), 0o555);
            try {
                const failure = await caught(m.prune());
                expect(isFcmError(failure, "CACHE_FAILED")).toBe(true);
                expect((failure as Error).message).toContain(stray);
                expect((failure as Error).cause).toBeDefined();
            } finally {
                await fs.chmod(path.join(wd, "archives"), 0o755);
            }
            // Asked again when it can be removed, it is.
            expect(await m.prune()).toContain(stray);
        },
    );

    test("a manager with nothing on disk removes nothing; a chain asks each of its managers", async () => {
        const memory = createMemoryManager({ packages: [{ name: "mem", version: "1.0.0", resources: [sd(B)] }] });
        expect(await memory.prune()).toEqual([]);
        const resolver = createResolver({
            resolveEntry: async () => {
                throw new Error("nothing");
            },
            read: async () => {
                throw new Error("nothing");
            },
        });
        expect(await resolver.prune()).toEqual([]);
        const xver = createXverResolver({ tables: {}, fhirVersion: "4.0.1", targetTypes: async () => undefined });
        expect(await xver.prune()).toEqual([]);

        const wd = dir();
        const disk = CanonicalManager({ packages: [], workingDir: wd });
        const chain = chainManagers(memory, disk);
        await chain.init();
        await disk.addLocalPackage({ name: "prune.a", version: "1.0.0", path: await folder("chain-a", A) });
        const before = records(wd);
        const revision = chain.revision();
        const removed = await chain.prune();
        expect(removed).toHaveLength(1);
        expect(before).toContain(path.basename(removed[0] as string));
        expect(chain.revision()).toBe(revision);
        expect((await chain.resolve(A)).url).toBe(A);
        expect((await chain.resolve(B)).url).toBe(B);
    });
});
