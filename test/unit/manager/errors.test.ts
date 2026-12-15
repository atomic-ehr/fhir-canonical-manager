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

    test("isFcmError and isNotFound on other errors: false", () => {
        expect(isFcmError(new Error("Cannot resolve canonical URL: x"))).toBe(false);
        expect(isNotFound(new Error("Cannot resolve canonical URL: x"))).toBe(false);
        expect(isNotFound(new FcmError("READ_FAILED", "x"))).toBe(false);
    });
});
