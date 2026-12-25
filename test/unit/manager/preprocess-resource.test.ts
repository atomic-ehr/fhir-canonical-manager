import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createCanonicalManager } from "../../../src";
import type { Resource } from "../../../src/types";

const TEST_CANONICAL = "http://example.org/fhir/StructureDefinition/TestProfile";

describe("patches.fhirResource: a resource as it is read", () => {
    const tmpRoot = path.join(process.cwd(), "tmp", "preprocess-resource-tests");
    const workingDir = path.join(tmpRoot, "working-dir");
    const localPackagePath = path.join(tmpRoot, "local-package");
    const resourceFilePath = path.join(localPackagePath, "StructureDefinition-TestProfile.json");

    const originalResource = {
        resourceType: "StructureDefinition",
        id: "TestProfile",
        url: TEST_CANONICAL,
        name: "TestProfile",
        description: "Original description",
    };

    beforeAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(localPackagePath, { recursive: true });

        await fs.writeFile(
            path.join(localPackagePath, "package.json"),
            JSON.stringify({ name: "test.package", version: "1.0.0" }),
        );
        await fs.writeFile(
            path.join(localPackagePath, ".index.json"),
            JSON.stringify({
                "index-version": 1,
                files: [
                    {
                        filename: "StructureDefinition-TestProfile.json",
                        resourceType: "StructureDefinition",
                        id: "TestProfile",
                        url: TEST_CANONICAL,
                        kind: "resource",
                        type: "StructureDefinition",
                    },
                ],
            }),
        );
        await fs.writeFile(resourceFilePath, JSON.stringify(originalResource));
    });

    afterAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    });

    test("should modify resources returned by read()", async () => {
        const manager = createCanonicalManager({
            packages: [],
            workingDir,
            patches: {
                fhirResource: [(_pkg, resource): Resource => ({ ...resource, description: "Modified description" })],
            },
        });

        await manager.addLocalPackage({
            name: "test.package",
            version: "1.0.0",
            path: localPackagePath,
        });
        await manager.init();

        const resource = await manager.resolve(TEST_CANONICAL);
        expect(resource.description).toBe("Modified description");
        await manager.destroy();
    });

    test("should modify resources returned by search()", async () => {
        const manager = createCanonicalManager({
            packages: [],
            workingDir: path.join(tmpRoot, "working-dir-search"),
            patches: {
                fhirResource: [(_pkg, resource): Resource => ({ ...resource, description: "Search modified" })],
            },
        });

        await manager.addLocalPackage({
            name: "test.package",
            version: "1.0.0",
            path: localPackagePath,
        });
        await manager.init();

        const results = await manager.search({ url: TEST_CANONICAL });
        expect(results).toHaveLength(1);
        expect(results[0]?.description).toBe("Search modified");
        await manager.destroy();
    });

    test("should not modify original file on disk", async () => {
        const manager = createCanonicalManager({
            packages: [],
            workingDir: path.join(tmpRoot, "working-dir-disk"),
            patches: {
                fhirResource: [(_pkg, resource): Resource => ({ ...resource, description: "Disk test modified" })],
            },
        });

        await manager.addLocalPackage({
            name: "test.package",
            version: "1.0.0",
            path: localPackagePath,
        });
        await manager.init();

        const resource = await manager.resolve(TEST_CANONICAL);
        expect(resource.description).toBe("Disk test modified");

        // File on disk should remain unchanged
        const fileContent = JSON.parse(await fs.readFile(resourceFilePath, "utf-8"));
        expect(fileContent.description).toBe("Original description");
        await manager.destroy();
    });

    test("should receive correct package info in context", async () => {
        let receivedPackage: { name: string; version: string } | undefined;

        const manager = createCanonicalManager({
            packages: [],
            workingDir: path.join(tmpRoot, "working-dir-pkg"),
            patches: {
                fhirResource: [
                    (pkg) => {
                        receivedPackage = pkg;
                        return undefined;
                    },
                ],
            },
        });

        await manager.addLocalPackage({
            name: "test.package",
            version: "1.0.0",
            path: localPackagePath,
        });
        await manager.init();

        await manager.resolve(TEST_CANONICAL);
        expect(receivedPackage).toEqual({ name: "test.package", version: "1.0.0" });
        await manager.destroy();
    });

    test("a packageJson handler and a fhirResource handler work together", async () => {
        const seen: string[] = [];
        const manager = createCanonicalManager({
            packages: [],
            workingDir: path.join(tmpRoot, "working-dir-both"),
            patches: {
                packageJson: [
                    (pkg) => {
                        seen.push(pkg.name);
                        return undefined;
                    },
                ],
                fhirResource: [(_pkg, resource): Resource => ({ ...resource, description: "Both phases work" })],
            },
        });

        await manager.addLocalPackage({
            name: "test.package",
            version: "1.0.0",
            path: localPackagePath,
        });
        await manager.init();

        const resource = await manager.resolve(TEST_CANONICAL);
        expect(resource.description).toBe("Both phases work");
        expect(seen).toContain("test.package");
        await manager.destroy();
    });
});
