import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CanonicalManager, FcmError, isFcmError, isNotFound } from "../../../src";

const caught = async (p: Promise<unknown>): Promise<unknown> => {
    try {
        await p;
    } catch (e) {
        return e;
    }
    throw new Error("expected a rejection");
};

describe("errors carry a stable code", () => {
    // Relative, as the other manager tests: the cache path is joined with process.cwd().
    const tmpRoot = path.join("tmp", "errors-tests");
    const localPath = path.join(tmpRoot, "local");
    const URL = "http://example.org/fhir/StructureDefinition/Coded";

    beforeAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(localPath, { recursive: true });
        await fs.writeFile(
            path.join(localPath, "package.json"),
            JSON.stringify({ name: "coded.pkg", version: "1.0.0" }),
        );
        await fs.writeFile(
            path.join(localPath, "StructureDefinition-Coded.json"),
            JSON.stringify({ resourceType: "StructureDefinition", id: "Coded", url: URL, version: "1.0.0" }),
        );
        await fs.writeFile(
            path.join(localPath, ".index.json"),
            JSON.stringify({
                "index-version": 1,
                files: [
                    {
                        filename: "StructureDefinition-Coded.json",
                        resourceType: "StructureDefinition",
                        id: "Coded",
                        url: URL,
                        version: "1.0.0",
                        kind: "resource",
                        type: "StructureDefinition",
                    },
                ],
            }),
        );
    });
    afterAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    });

    test("a method before init(): NOT_INITIALIZED", async () => {
        const m = CanonicalManager({ packages: [], workingDir: path.join(tmpRoot, "wd-0") });
        const e = await caught(m.packages());
        expect(e).toBeInstanceOf(FcmError);
        expect((e as FcmError).code).toBe("NOT_INITIALIZED");
        expect((e as FcmError).message).toBe("CanonicalManager not initialized. Call init() first.");
    });

    test("both packageIndex and ignorePackageIndex: INVALID_CONFIG", async () => {
        const m = CanonicalManager({
            packages: [],
            workingDir: path.join(tmpRoot, "wd-1"),
            packageIndex: "use",
            ignorePackageIndex: true,
        });
        expect(isFcmError(await caught(m.init()), "INVALID_CONFIG")).toBe(true);
    });

    describe("on an initialized manager", () => {
        const m = CanonicalManager({ packages: [], workingDir: path.join(tmpRoot, "wd-2") });
        beforeAll(async () => {
            await m.init();
            await m.addLocalPackage({ name: "coded.pkg", version: "1.0.0", path: localPath });
        });

        test("a url the index does not know: NOT_FOUND, from resolveEntry and from resolve", async () => {
            for (const call of [m.resolveEntry("http://nowhere.test/X"), m.resolve("http://nowhere.test/X")]) {
                const e = await caught(call);
                expect(isFcmError(e, "NOT_FOUND")).toBe(true);
                expect(isNotFound(e)).toBe(true);
                expect((e as Error).message).toBe("Cannot resolve canonical URL: http://nowhere.test/X");
            }
        });

        test("a known url, but not in the version or package asked for: NO_MATCH", async () => {
            expect((await m.resolveEntry(URL)).url).toBe(URL);
            for (const call of [m.resolveEntry(URL, { version: "9.9.9" }), m.resolve(URL, { package: "other.pkg" })]) {
                const e = await caught(call);
                expect(isFcmError(e, "NO_MATCH")).toBe(true);
                expect(isNotFound(e)).toBe(true);
            }
        });

        test("read() of an id the index does not know: INVALID_REFERENCE", async () => {
            const e = await caught(m.read({ id: "no-such-id", resourceType: "StructureDefinition" }));
            expect(isFcmError(e, "INVALID_REFERENCE")).toBe(true);
            expect(isNotFound(e)).toBe(false);
        });

        test("packageJson() of a package that is not installed: PACKAGE_NOT_FOUND", async () => {
            expect(isFcmError(await caught(m.packageJson("no.such.pkg")), "PACKAGE_NOT_FOUND")).toBe(true);
        });

        test("addTgzPackage of a missing archive: INSTALL_FAILED", async () => {
            const e = await caught(m.addTgzPackage({ archivePath: path.join(tmpRoot, "missing.tgz") }));
            expect(isFcmError(e, "INSTALL_FAILED")).toBe(true);
            expect((e as Error).message).toStartWith("TGZ archive not found:");
        });

        test("addLocalPackage of a missing folder: INSTALL_FAILED", async () => {
            const e = await caught(
                m.addLocalPackage({ name: "gone.pkg", version: "1.0.0", path: path.join(tmpRoot, "no-such-folder") }),
            );
            expect(isFcmError(e, "INSTALL_FAILED")).toBe(true);
        });
    });

    test("a package reference that is not name@version: INVALID_PACKAGE_REF", async () => {
        const { parsePackageRef } = await import("../../../src/manager/package-spec");
        const e = await caught(Promise.resolve().then(() => parsePackageRef("   ")));
        expect(isFcmError(e, "INVALID_PACKAGE_REF")).toBe(true);
    });

    test("a package is named name or name@version; nothing else is guessed at", async () => {
        const { parsePackageRef, isValidPackageRef } = await import("../../../src/manager/package-spec");
        expect(parsePackageRef("hl7.fhir.r4.core@4.0.1")).toEqual({ name: "hl7.fhir.r4.core", version: "4.0.1" });
        expect(parsePackageRef("hl7.fhir.r4.core")).toEqual({ name: "hl7.fhir.r4.core", version: "latest" });
        expect(parsePackageRef(" @scope/pkg@1.0.0-ballot ")).toEqual({ name: "@scope/pkg", version: "1.0.0-ballot" });
        expect(parsePackageRef("@scope/pkg")).toEqual({ name: "@scope/pkg", version: "latest" });
        // `name@` used to be the latest, `name#version` a package of that name, a name with a
        // space a name.
        for (const ref of [
            "hl7.fhir.r4.core@",
            "hl7.fhir.r4.core#4.0.1",
            "bad name@1.0.0",
            "name@1 0",
            "@scope/",
            "",
        ]) {
            const e = await caught(Promise.resolve().then(() => parsePackageRef(ref)));
            expect([ref, isFcmError(e, "INVALID_PACKAGE_REF")]).toEqual([ref, true]);
            expect(String((e as Error).message)).toContain(JSON.stringify(ref));
        }
        // The FHIR way of writing it is named in the error, not only refused.
        const hash = await caught(Promise.resolve().then(() => parsePackageRef("hl7.fhir.r4.core#4.0.1")));
        expect(String((hash as Error).message)).toContain("not name#version");
        expect(isValidPackageRef("hl7.fhir.r4.core@")).toBe(false);
        expect(isValidPackageRef("hl7.fhir.r4.core@4.0.1")).toBe(true);
        expect(isValidPackageRef("@scope/pkg@1.0.0")).toBe(true);
        // A scope with dots and a version with build metadata are names and versions; a range is not.
        expect(parsePackageRef("@my.org/pkg@1.0.0+build.5")).toEqual({ name: "@my.org/pkg", version: "1.0.0+build.5" });
        expect(isValidPackageRef("@my.org/pkg@1.0.0+build.5")).toBe(true);
        const range = await caught(Promise.resolve().then(() => parsePackageRef("hl7.fhir.r4.core@^4.0.0")));
        expect(range).toMatchObject({ code: "INVALID_PACKAGE_REF" });
        expect(String((range as Error).message)).toContain("a range");
        expect(isValidPackageRef("hl7.fhir.r4.core@~4.0")).toBe(false);
        expect(isValidPackageRef("https://packages.test/a.tgz")).toBe(true);
    });

    test("a list of packages or a dependency with such a name: an error before anything is installed", async () => {
        const workingDir = path.join(tmpRoot, "bad-refs");
        for (const ref of ["some.pkg@", "some.pkg#1.0.0"]) {
            const listed = CanonicalManager({ packages: [ref], workingDir });
            expect(isFcmError(await caught(listed.init()), "INVALID_PACKAGE_REF")).toBe(true);

            const ready = CanonicalManager({ packages: [], workingDir });
            await ready.init();
            const revision = ready.revision();
            expect(isFcmError(await caught(ready.addPackages(ref)), "INVALID_PACKAGE_REF")).toBe(true);
            expect(
                isFcmError(
                    await caught(
                        ready.addLocalPackage({ name: "x.pkg", version: "1.0.0", path: tmpRoot, dependencies: [ref] }),
                    ),
                    "INVALID_PACKAGE_REF",
                ),
            ).toBe(true);
            // Nothing changed, and the list is as it was.
            expect(ready.revision()).toBe(revision);
            expect(await ready.packages()).toEqual([]);
            await ready.destroy();
        }
        // No folder was made for a list that names no package.
        const made = await fs.readdir(workingDir).catch(() => [] as string[]);
        expect(made.filter((f) => /^[0-9a-f]{64}$/.test(f)).length).toBeLessThanOrEqual(1);
    });

    test("isFcmError and isNotFound on other errors: false", () => {
        expect(isFcmError(new Error("Cannot resolve canonical URL: x"))).toBe(false);
        expect(isNotFound(new Error("Cannot resolve canonical URL: x"))).toBe(false);
        expect(isNotFound(new FcmError("READ_FAILED", "x"))).toBe(false);
    });
});
