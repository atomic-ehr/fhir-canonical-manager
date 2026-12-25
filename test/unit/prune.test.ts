import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import {
    chainManagers,
    createCanonicalManager,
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
        const m = createCanonicalManager({ packages: [], workingDir: wd });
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
        const again = createCanonicalManager({ packages: [], workingDir: wd });
        await again.init();
        await again.addLocalPackage({ name: "prune.a", version: "1.0.0", path: path.join(tmpRoot, "rec-a") });
        await again.addLocalPackage({ name: "prune.b", version: "1.0.0", path: path.join(tmpRoot, "rec-b") });
        expect(records(wd)).toContain(after[0] as string);
    });

    test("a copy of a local folder that was replaced is removed, the one of the list stays", async () => {
        const wd = dir();
        const m = createCanonicalManager({ packages: [], workingDir: wd });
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
        const m = createCanonicalManager({ packages: [], workingDir: wd });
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
        const m = createCanonicalManager({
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
        const m = createCanonicalManager({ packages: [], workingDir: wd });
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

    test("a package of the list that lies inside the directory stays: a local folder under locals/, an archive under resolve-missing/", async () => {
        const wd = dir();
        await fs.mkdir(path.join(wd, "locals"), { recursive: true });
        await fs.mkdir(path.join(wd, "resolve-missing", "custom"), { recursive: true });
        // Sources of the caller's own, put where the manager keeps its copies.
        const source = path.join(wd, "locals", "mine");
        await fs.cp(await folder("inside-a", A), source, { recursive: true });
        const tgz = path.join(wd, "resolve-missing", "custom", "source.tgz");
        await fs.copyFile(await archive("inside-b.tgz", "prune.b", B), tgz);
        await fs.writeFile(path.join(wd, "resolve-missing", "stray.tgz"), "not of the list");
        // A neighbour whose name only begins like a source's is not that source.
        await fs.mkdir(path.join(wd, "locals", "min"));
        await fs.mkdir(path.join(wd, "resolve-missing", "cust"));

        const m = createCanonicalManager({ packages: [tgz], workingDir: wd });
        await m.init();
        await m.addLocalPackage({ name: "prune.a", version: "1.0.0", path: source });

        const removed = await m.prune();

        expect(removed).toContain(path.join(wd, "resolve-missing", "stray.tgz"));
        expect(removed).toContain(path.join(wd, "locals", "min"));
        expect(removed).toContain(path.join(wd, "resolve-missing", "cust"));
        expect(existsSync(path.join(source, "package.json"))).toBe(true);
        expect(existsSync(tgz)).toBe(true);
        // The manager is whole after it is made again from its sources.
        await m.destroy();
        await m.init();
        expect((await m.resolve(A)).url).toBe(A);
        expect((await m.resolve(B)).url).toBe(B);
    });

    test.skipIf(process.platform === "win32")(
        "a package named through a link stays where it really is: a folder, an archive, a directory reached by a link",
        async () => {
            const real = dir();
            await fs.mkdir(path.join(real, "locals"), { recursive: true });
            await fs.mkdir(path.join(real, "resolve-missing"), { recursive: true });
            // The working directory is named through a link, and so are the sources in it.
            const wd = path.join(tmpRoot, `linked-${n}`);
            await fs.symlink(real, wd, "dir");
            await fs.cp(await folder("link-a", A), path.join(real, "locals", "mine"), { recursive: true });
            await fs.copyFile(
                await archive("link-b.tgz", "prune.b", B),
                path.join(real, "resolve-missing", "mine.tgz"),
            );
            const source = path.join(tmpRoot, `source-${n}`);
            await fs.symlink(path.join(real, "locals", "mine"), source, "dir");
            const tgz = path.join(tmpRoot, `source-${n}.tgz`);
            await fs.symlink(path.join(real, "resolve-missing", "mine.tgz"), tgz, "file");
            await fs.mkdir(path.join(real, "locals", "stray"));

            const m = createCanonicalManager({ packages: [], workingDir: wd });
            await m.init();
            await m.addLocalPackage({ name: "prune.a", version: "1.0.0", path: source });
            await m.addTgzPackage({ archivePath: tgz });

            const removed = await m.prune();

            expect(removed).toContain(path.join(wd, "locals", "stray"));
            expect(existsSync(path.join(real, "locals", "mine", "package.json"))).toBe(true);
            expect(existsSync(path.join(real, "resolve-missing", "mine.tgz"))).toBe(true);
            await m.destroy();
            await m.init();
            expect((await m.resolve(A)).url).toBe(A);
            expect((await m.resolve(B)).url).toBe(B);
        },
    );

    test.skipIf(process.platform === "win32")(
        "a package named through links one after another: every link on the way stays",
        async () => {
            const wd = dir();
            await fs.mkdir(path.join(wd, "locals", "deep"), { recursive: true });
            await fs.mkdir(path.join(wd, "resolve-missing"), { recursive: true });
            // source → locals/current → locals/mine, the folder of the package.
            await fs.cp(await folder("chain-link-a", A), path.join(wd, "locals", "mine"), { recursive: true });
            await fs.symlink("mine", path.join(wd, "locals", "current"), "dir");
            const source = path.join(wd, "source");
            await fs.symlink(path.join(wd, "locals", "current"), source, "dir");
            // An archive behind a link in a folder above it, and a link again under that:
            // via/ → locals/deep/, and in it b.tgz → ../real-b.tgz, the file.
            await fs.copyFile(await archive("chain-link-b.tgz", "prune.b", B), path.join(wd, "locals", "real-b.tgz"));
            await fs.symlink("../real-b.tgz", path.join(wd, "locals", "deep", "b.tgz"), "file");
            await fs.symlink(path.join(wd, "locals", "deep"), path.join(wd, "resolve-missing", "via"), "dir");
            const tgz = path.join(wd, "resolve-missing", "via", "b.tgz");
            // Links in a circle, and a link to nothing: not of the list, and removed as links.
            await fs.symlink("loop-b", path.join(wd, "locals", "loop-a"));
            await fs.symlink("loop-a", path.join(wd, "locals", "loop-b"));
            await fs.symlink("nowhere", path.join(wd, "locals", "dangling"));

            const m = createCanonicalManager({ packages: [], workingDir: wd });
            await m.init();
            await m.addLocalPackage({ name: "prune.a", version: "1.0.0", path: source });
            await m.addTgzPackage({ archivePath: tgz });

            const removed = await m.prune();

            expect(removed).toContain(path.join(wd, "locals", "loop-a"));
            expect(removed).toContain(path.join(wd, "locals", "loop-b"));
            expect(removed).toContain(path.join(wd, "locals", "dangling"));
            for (const kept of [
                "locals/current",
                "locals/mine",
                "locals/deep",
                "locals/real-b.tgz",
                "resolve-missing/via",
            ]) {
                expect(removed).not.toContain(path.join(wd, kept));
            }
            expect(existsSync(path.join(source, "package.json"))).toBe(true);
            expect(existsSync(tgz)).toBe(true);
            await m.destroy();
            await m.init();
            expect((await m.resolve(A)).url).toBe(A);
            expect((await m.resolve(B)).url).toBe(B);
        },
    );

    test.skipIf(process.platform === "win32")(
        "a link that goes up again: the folder it passes through stays, and `..` is read where the walk really is",
        async () => {
            const wd = dir();
            await fs.mkdir(path.join(wd, "locals", "sub"), { recursive: true });
            await fs.mkdir(path.join(wd, "resolve-missing", "inner"), { recursive: true });
            // source → locals/sub/../mine: sub is a folder the path only passes through.
            await fs.cp(await folder("up-a", A), path.join(wd, "locals", "mine"), { recursive: true });
            const source = path.join(wd, "source");
            await fs.symlink("locals/sub/../mine", source, "dir");
            // other → locals/jump/../pkg, and jump → resolve-missing/inner: `..` of it is
            // resolve-missing, not locals. A folder of that name in locals is not the package.
            await fs.cp(await folder("up-b", B), path.join(wd, "resolve-missing", "pkg"), { recursive: true });
            await fs.mkdir(path.join(wd, "locals", "pkg"));
            await fs.symlink(path.join(wd, "resolve-missing", "inner"), path.join(wd, "locals", "jump"), "dir");
            const other = path.join(wd, "other");
            await fs.symlink("locals/jump/../pkg", other, "dir");

            const m = createCanonicalManager({ packages: [], workingDir: wd });
            await m.init();
            await m.addLocalPackage({ name: "prune.a", version: "1.0.0", path: source });
            await m.addLocalPackage({ name: "prune.b", version: "1.0.0", path: other });

            const removed = await m.prune();

            expect(removed).toContain(path.join(wd, "locals", "pkg"));
            for (const kept of [
                "locals/sub",
                "locals/mine",
                "locals/jump",
                "resolve-missing/inner",
                "resolve-missing/pkg",
            ]) {
                expect(removed).not.toContain(path.join(wd, kept));
                expect(existsSync(path.join(wd, kept))).toBe(true);
            }
            await m.destroy();
            await m.init();
            expect((await m.resolve(A)).url).toBe(A);
            expect((await m.resolve(B)).url).toBe(B);
        },
    );

    test.skipIf(process.platform === "win32")(
        "a source that became links without end is an error before anything is removed",
        async () => {
            for (const turn of ["a circle", "into itself"]) {
                const wd = dir();
                const m = createCanonicalManager({ packages: [], workingDir: wd });
                await m.init();
                const source = path.join(wd, "locals", "round");
                await fs.cp(await folder(`round-${n}`, A), source, { recursive: true });
                await m.addLocalPackage({ name: "prune.a", version: "1.0.0", path: source });
                await fs.rm(source, { recursive: true, force: true });
                if (turn === "a circle") {
                    await fs.symlink("round-2", source);
                    await fs.symlink("round", path.join(wd, "locals", "round-2"));
                } else {
                    // round → round/x: every step gives a longer path, none of them twice.
                    await fs.symlink("round/x", source);
                }
                await fs.writeFile(path.join(wd, "locals", "stray"), "stray");
                const before = records(wd);
                expect(before.length).toBeGreaterThan(1);

                const failure = await caught(m.prune());

                expect(isFcmError(failure, "CACHE_FAILED")).toBe(true);
                expect((failure as Error).message).toContain(source);
                expect((failure as Error).message).toContain("links");
                // Nothing was removed, and the answers are there.
                expect(records(wd)).toEqual(before);
                expect(existsSync(path.join(wd, "locals", "stray"))).toBe(true);
                expect((await m.resolve(A)).url).toBe(A);
            }
        },
    );

    test.skipIf(process.platform === "win32")(
        "a link in place of a folder of the cache is not followed: nothing is removed through it",
        async () => {
            const wd = dir();
            const elsewhere = path.join(tmpRoot, `elsewhere-${n}`);
            await fs.mkdir(path.join(elsewhere, "b".repeat(64)), { recursive: true });
            await fs.writeFile(path.join(elsewhere, "theirs.tgz"), "theirs");
            await fs.writeFile(path.join(elsewhere, "README.md"), `- \`${"c".repeat(64)}\` (npm)\n    - x@1.0.0\n`);
            await fs.mkdir(wd, { recursive: true });
            for (const name of ["archives", "locals", "resolve-missing"]) {
                await fs.symlink(elsewhere, path.join(wd, name), "dir");
            }
            await fs.symlink(path.join(elsewhere, "b".repeat(64)), path.join(wd, "b".repeat(64)), "dir");
            await fs.symlink(path.join(elsewhere, "README.md"), path.join(wd, "README.md"), "file");

            // A manager that keeps no copy of its own there: its list is empty.
            const m = createCanonicalManager({ packages: [], workingDir: wd });
            await m.init();

            expect(await m.prune()).toEqual([]);
            expect(readdirSync(elsewhere).sort()).toEqual(["README.md", "b".repeat(64), "theirs.tgz"].sort());
            expect(readFileSync(path.join(elsewhere, "README.md"), "utf-8")).toContain("c".repeat(64));
            expect(existsSync(path.join(wd, "b".repeat(64)))).toBe(true);
        },
    );

    test("the directory is the one named when the manager was made, wherever the process goes afterwards", async () => {
        const base = path.join(tmpRoot, `base-${++n}`);
        const next = path.join(base, "next");
        await fs.mkdir(next, { recursive: true });
        const cwd = process.cwd();
        process.chdir(base);
        try {
            const m = createCanonicalManager({ packages: [], workingDir: "rel" });
            await m.init();
            await m.addLocalPackage({ name: "prune.a", version: "1.0.0", path: await folder("rel-a", A) });
            expect(records(path.join(base, "rel"))).toHaveLength(2);
            // Records of somebody else, under the same relative name from another folder.
            await fs.mkdir(path.join(next, "rel", "d".repeat(64)), { recursive: true });

            process.chdir(next);
            const removed = await m.prune();

            expect(removed).toHaveLength(1);
            expect(path.dirname(removed[0] as string)).toBe(await fs.realpath(path.join(base, "rel")));
            expect(existsSync(path.join(next, "rel", "d".repeat(64)))).toBe(true);
            expect(records(path.join(base, "rel"))).toHaveLength(1);
            // And it builds there too.
            await m.addLocalPackage({ name: "prune.b", version: "1.0.0", path: await folder("rel-b", B) });
            expect(records(path.join(base, "rel"))).toHaveLength(2);
            expect(existsSync(path.join(next, "rel", "README.md"))).toBe(false);
        } finally {
            process.chdir(cwd);
        }
    });

    test("the README: only the lines the manager wrote for a record go with it, and a record already gone is forgotten", async () => {
        const wd = dir();
        const m = createCanonicalManager({ packages: [], workingDir: wd });
        await m.init();
        await m.addLocalPackage({ name: "prune.a", version: "1.0.0", path: await folder("readme-a", A) });
        await m.addLocalPackage({ name: "prune.b", version: "1.0.0", path: await folder("readme-b", B) });
        const readmePath = path.join(wd, "README.md");
        const written = readFileSync(readmePath, "utf-8");
        // An indented note of the reader's own, right after the package line of the record with a.
        const noted = written.replace("    - prune.a@1.0.0\n- ", "    - prune.a@1.0.0\n  my note\n- ");
        expect(noted).not.toBe(written);
        await fs.writeFile(readmePath, noted);
        // A record that a call before this one removed and did not get to say so.
        const lines = written.split("\n");
        const empty = records(wd).find(
            (key) => lines[lines.findIndex((l) => l.includes(key)) + 1] === "    - _no packages_",
        );
        expect(empty).toBeDefined();
        await fs.rm(path.join(wd, empty as string), { recursive: true, force: true });

        const removed = await m.prune();

        expect(removed).toHaveLength(1);
        const readme = readFileSync(readmePath, "utf-8");
        expect(readme).toContain("  my note\n");
        expect(readme).not.toContain(empty as string);
        expect(readme).not.toContain("_no packages_");
        expect(readme).not.toContain(path.basename(removed[0] as string));
        expect(readme.match(/^- `/gm)).toHaveLength(1);
    });

    test("a manager that is not initialized has nothing to name: NOT_INITIALIZED, and nothing is removed", async () => {
        const wd = dir();
        const first = createCanonicalManager({ packages: [], workingDir: wd });
        await first.init();
        await first.addLocalPackage({ name: "prune.a", version: "1.0.0", path: await folder("ni-a", A) });
        const before = records(wd);

        const fresh = createCanonicalManager({ packages: [], workingDir: wd });
        expect(isFcmError(await caught(fresh.prune()), "NOT_INITIALIZED")).toBe(true);
        await first.destroy();
        expect(isFcmError(await caught(first.prune()), "NOT_INITIALIZED")).toBe(true);
        expect(records(wd)).toEqual(before);
        expect(inside(wd, "locals")).toHaveLength(1);
    });

    test("it waits for the change before it: the record of a package being added is not removed", async () => {
        const wd = dir();
        const m = createCanonicalManager({ packages: [], workingDir: wd });
        await m.init();
        const at = await folder("queue-a", A);
        const adding = m.addLocalPackage({ name: "prune.a", version: "1.0.0", path: at });
        const pruning = m.prune();
        const [, removed] = await Promise.all([adding, pruning]);
        // The record of the empty list went; the one of the list with the package is in place.
        expect(removed).toHaveLength(1);
        expect(records(wd)).toHaveLength(1);
        expect((await m.resolve(A)).url).toBe(A);
        const reader = createCanonicalManager({ packages: [], workingDir: wd });
        await reader.init();
        await reader.addLocalPackage({ name: "prune.a", version: "1.0.0", path: at });
        expect(records(wd)).toHaveLength(2);
    });

    test("two managers over one directory: the other one loses its record, and builds it again when asked to", async () => {
        const wd = dir();
        const one = createCanonicalManager({ packages: [], workingDir: wd });
        const other = createCanonicalManager({ packages: [], workingDir: wd });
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
        const m = createCanonicalManager({ packages: [], workingDir: wd });
        await m.init();
        await fs.rm(wd, { recursive: true, force: true });
        expect(await m.prune()).toEqual([]);
    });

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "what cannot be removed is an error that names it: CACHE_FAILED",
        async () => {
            const wd = dir();
            const m = createCanonicalManager({ packages: [], workingDir: wd });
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
                // The README says what is there after a call that failed, too.
                const readme = readFileSync(path.join(wd, "README.md"), "utf-8");
                for (const key of readme.match(/[a-f0-9]{64}/g) ?? [])
                    expect(existsSync(path.join(wd, key))).toBe(true);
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
        const disk = createCanonicalManager({ packages: [], workingDir: wd });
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
