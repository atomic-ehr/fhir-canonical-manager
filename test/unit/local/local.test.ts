import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isFcmError } from "../../../src";
import { installLocalFolder, sameArchive } from "../../../src/local";

const RESOURCE_CONTENT = {
    resourceType: "StructureDefinition",
    id: "LocalTestResource",
    url: "http://example.org/StructureDefinition/LocalTestResource",
};

const createLocalPackageSource = async (dir: string) => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify(
            {
                name: "local.test.package",
                version: "1.0.0",
            },
            null,
            2,
        ),
    );
    await fs.writeFile(
        path.join(dir, ".index.json"),
        JSON.stringify(
            {
                "index-version": 1,
                files: [
                    {
                        filename: "StructureDefinition-LocalTestResource.json",
                        resourceType: "StructureDefinition",
                        id: "LocalTestResource",
                        url: RESOURCE_CONTENT.url,
                    },
                ],
            },
            null,
            2,
        ),
    );
    await fs.writeFile(
        path.join(dir, "StructureDefinition-LocalTestResource.json"),
        JSON.stringify(RESOURCE_CONTENT, null, 2),
    );
};

// Creates a source folder with ONLY FHIR resources (no package.json)
const createLocalPackageSourceWithoutPackageJson = async (dir: string) => {
    await fs.mkdir(dir, { recursive: true });
    // NO package.json created!
    await fs.writeFile(
        path.join(dir, ".index.json"),
        JSON.stringify(
            {
                "index-version": 1,
                files: [
                    {
                        filename: "StructureDefinition-LocalTestResource.json",
                        resourceType: "StructureDefinition",
                        id: "LocalTestResource",
                        url: RESOURCE_CONTENT.url,
                    },
                ],
            },
            null,
            2,
        ),
    );
    await fs.writeFile(
        path.join(dir, "StructureDefinition-LocalTestResource.json"),
        JSON.stringify(RESOURCE_CONTENT, null, 2),
    );
};

describe("installLocalFolder", () => {
    const tmpRoot = path.join(process.cwd(), "tmp", "local-install-tests");
    const sourceDir = path.join(tmpRoot, "source");
    const destDir = path.join(tmpRoot, "workspace");

    beforeAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        await createLocalPackageSource(sourceDir);
    });

    afterAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    });

    test("adds dependencies to generated package.json", async () => {
        const config = {
            name: "local.test.package",
            version: "1.0.0",
            path: sourceDir,
            dependencies: ["dep.pkg.one@1.0.0", "./relative/path", "dep.pkg.two@2.0.0"],
        };

        await installLocalFolder(config, destDir);

        const pkgPath = path.join(destDir, "node_modules", "local.test.package", "package.json");
        const pkgJson = JSON.parse(await fs.readFile(pkgPath, "utf-8"));

        expect(pkgJson.dependencies?.["dep.pkg.one"]).toBe("1.0.0");
        expect(pkgJson.dependencies?.["dep.pkg.two"]).toBe("2.0.0");
        expect(pkgJson.dependencies?.["./relative/path"]).toBeUndefined();
    });

    test("creates package.json with dependencies when source has none", async () => {
        // Create source folder without package.json
        const noPkgJsonSourceDir = path.join(tmpRoot, "no-pkg-json-source");
        const noPkgJsonDestDir = path.join(tmpRoot, "no-pkg-json-workspace");
        await createLocalPackageSourceWithoutPackageJson(noPkgJsonSourceDir);

        const config = {
            name: "test.no.pkgjson",
            version: "1.0.0",
            path: noPkgJsonSourceDir,
            dependencies: ["hl7.fhir.r4.core@4.0.1", "another.pkg@2.0.0"],
        };

        await installLocalFolder(config, noPkgJsonDestDir);

        const pkgPath = path.join(noPkgJsonDestDir, "node_modules", "test.no.pkgjson", "package.json");
        const pkgJson = JSON.parse(await fs.readFile(pkgPath, "utf-8"));

        // Verify package.json was created with correct metadata
        expect(pkgJson.name).toBe("test.no.pkgjson");
        expect(pkgJson.version).toBe("1.0.0");
        expect(pkgJson.private).toBe(true);

        // Verify dependencies were added
        expect(pkgJson.dependencies?.["hl7.fhir.r4.core"]).toBe("4.0.1");
        expect(pkgJson.dependencies?.["another.pkg"]).toBe("2.0.0");
    });
});

describe("a local folder without .index.json: every resource file is read", () => {
    const tmpRoot = path.join(process.cwd(), "tmp", "local-index-tests");
    const sourceDir = path.join(tmpRoot, "source");
    const destDir = path.join(tmpRoot, "workspace");

    afterAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    });

    test("a file that is not JSON is an error, not a resource that silently is not there", async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(sourceDir, { recursive: true });
        await fs.writeFile(path.join(sourceDir, "StructureDefinition-Good.json"), JSON.stringify(RESOURCE_CONTENT));
        await fs.writeFile(path.join(sourceDir, "StructureDefinition-Broken.json"), "{ not json");
        let error: unknown;
        try {
            await installLocalFolder({ name: "broken.pkg", version: "1.0.0", path: sourceDir }, destDir);
        } catch (e) {
            error = e;
        }
        expect(isFcmError(error, "INSTALL_FAILED")).toBe(true);
        expect((error as Error).message).toContain("StructureDefinition-Broken.json");
    });
});

describe("sameArchive: the dependency the package manager wrote for an archive", () => {
    const root = path.join(process.cwd(), "tmp", "same-archive");
    const base = path.join(root, "node");
    const archive = path.join(root, "zz-example.tgz");

    test("the path itself, or file:<path>, absolute or relative to the folder of package.json", () => {
        expect(sameArchive(archive, archive, base)).toBe(true);
        expect(sameArchive(`file:${archive}`, archive, base)).toBe(true);
        expect(sameArchive("file:../zz-example.tgz", archive, base)).toBe(true);
        expect(sameArchive("../zz-example.tgz", archive, base)).toBe(true);
    });

    test("relative to the folder of package.json, not to the current one", () => {
        expect(sameArchive(path.relative(process.cwd(), archive), archive, base)).toBe(false);
    });

    test("another archive is not it, whether its name starts the same way or not", () => {
        expect(sameArchive("file:../aa-example.tgz", archive, base)).toBe(false);
        expect(sameArchive(`file:${archive}.old`, archive, base)).toBe(false);
        expect(sameArchive(`${archive}-1`, archive, base)).toBe(false);
    });
});
