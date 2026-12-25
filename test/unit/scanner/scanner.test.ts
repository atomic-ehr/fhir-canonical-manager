import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createCacheRecord } from "../../../src/cache";
import {
    isValidFileEntry,
    isValidIndexFile,
    loadPackage,
    loadPackagesIntoCache,
    parseIndex,
    processIndex,
    type ScanOptions,
} from "../../../src/scanner";
import type { PackageIndexMode, PackageJson, Patches, PatchReportSink } from "../../../src/types";

/** Write an empty stub file so processIndex's fileExists check passes. */
const touchFile = (filePath: string) => fs.writeFile(filePath, "{}");

/** ScanOptions with a no-op patch + no-op report; override per test. Patches are normalized
 *  from a partial (every phase defaults to an empty handler list). */
const mkScanOptions = (
    overrides: { packageIndexMode?: PackageIndexMode; patches?: Partial<Patches>; report?: PatchReportSink } = {},
): ScanOptions => ({
    packageIndexMode: overrides.packageIndexMode ?? "use",
    report: overrides.report ?? (() => {}),
    patches: {
        packageJson: overrides.patches?.packageJson ?? [],
        indexEntry: overrides.patches?.indexEntry ?? [],
        fhirResource: overrides.patches?.fhirResource ?? [],
    },
});

describe("Scanner Module", () => {
    let tempDir: string;

    beforeEach(async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "scanner-test-"));
    });

    afterEach(async () => {
        try {
            await fs.rm(tempDir, { recursive: true, force: true });
        } catch {
            // Ignore cleanup errors
        }
    });

    describe("isValidFileEntry", () => {
        test("should validate correct file entry", () => {
            const entry = {
                filename: "Patient.json",
                resourceType: "StructureDefinition",
                id: "Patient",
                url: "http://hl7.org/fhir/StructureDefinition/Patient",
                version: "4.0.1",
                kind: "resource",
                type: "Patient",
            };

            expect(isValidFileEntry(entry)).toBe(true);
        });

        test("should validate minimal file entry", () => {
            const entry = {
                filename: "Patient.json",
                resourceType: "StructureDefinition",
                id: "Patient",
            };

            expect(isValidFileEntry(entry)).toBe(true);
        });

        test("should reject entry without required fields", () => {
            expect(isValidFileEntry({})).toBe(false);
            expect(isValidFileEntry({ filename: "test.json" })).toBe(false);
            expect(isValidFileEntry({ filename: "test.json", resourceType: "Test" })).toBe(false);
        });

        test("should reject entry with wrong field types", () => {
            const entry = {
                filename: 123, // Should be string
                resourceType: "StructureDefinition",
                id: "Patient",
            };

            expect(isValidFileEntry(entry)).toBe(false);
        });

        test("should reject null or undefined", () => {
            expect(isValidFileEntry(null)).toBe(false);
            expect(isValidFileEntry(undefined)).toBe(false);
        });

        test("should accept null values in optional fields (UK Core compatibility)", () => {
            // UK Core packages have entries with "kind": null
            const entry = {
                filename: "UKCore-Patient.json",
                resourceType: "StructureDefinition",
                id: "UKCore-Patient",
                url: "https://fhir.hl7.org.uk/StructureDefinition/UKCore-Patient",
                version: "2.0.0",
                kind: null,
                type: null,
            };

            expect(isValidFileEntry(entry)).toBe(true);
        });
    });

    describe("isValidIndexFile", () => {
        test("should validate correct index file", () => {
            const index = {
                "index-version": 1,
                files: [
                    {
                        filename: "Patient.json",
                        resourceType: "StructureDefinition",
                        id: "Patient",
                    },
                ],
            };

            expect(isValidIndexFile(index)).toBe(true);
        });

        test("should validate empty files array", () => {
            const index = {
                "index-version": 1,
                files: [],
            };

            expect(isValidIndexFile(index)).toBe(true);
        });

        test("should reject missing index-version", () => {
            const index = {
                files: [],
            };

            expect(isValidIndexFile(index)).toBe(false);
        });

        test("should reject non-numeric index-version", () => {
            const index = {
                "index-version": "1",
                files: [],
            };

            expect(isValidIndexFile(index)).toBe(false);
        });

        test("should reject invalid file entries", () => {
            const index = {
                "index-version": 1,
                files: [{ filename: "valid.json", resourceType: "Test", id: "test" }, { invalid: "entry" }],
            };

            expect(isValidIndexFile(index)).toBe(false);
        });

        test("should accept index-version 0 (UK Core compatibility)", () => {
            // UK Core packages use index-version: 0
            const index = {
                "index-version": 0,
                files: [
                    {
                        filename: "UKCore-Patient.json",
                        resourceType: "StructureDefinition",
                        id: "UKCore-Patient",
                    },
                ],
            };

            expect(isValidIndexFile(index)).toBe(true);
        });
    });

    describe("parseIndex", () => {
        test("should parse valid JSON index", () => {
            const indexContent = JSON.stringify({
                "index-version": 1,
                files: [
                    {
                        filename: "Patient.json",
                        resourceType: "StructureDefinition",
                        id: "Patient",
                        url: "http://hl7.org/fhir/StructureDefinition/Patient",
                    },
                ],
            });

            const result = parseIndex(indexContent, "test.json");

            expect(result).not.toBeNull();
            expect(result?.["index-version"]).toBe(1);
            expect(result?.files).toHaveLength(1);
        });

        test("should return null for invalid JSON", () => {
            const result = parseIndex("not valid json", "test.json");
            expect(result).toBeNull();
        });

        test("should return null for invalid index structure", () => {
            const indexContent = JSON.stringify({
                version: 1,
                items: [],
            });

            const result = parseIndex(indexContent, "test.json");
            expect(result).toBeNull();
        });
    });

    describe("processIndex", () => {
        test("should process index file and populate cache", async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "package");
            await fs.mkdir(packagePath, { recursive: true });

            const indexContent = {
                "index-version": 1,
                files: [
                    {
                        filename: "Patient.json",
                        resourceType: "StructureDefinition",
                        id: "Patient",
                        url: "http://hl7.org/fhir/StructureDefinition/Patient",
                        version: "4.0.1",
                        kind: "resource",
                        type: "Patient",
                    },
                    {
                        filename: "Observation.json",
                        resourceType: "StructureDefinition",
                        id: "Observation",
                        url: "http://hl7.org/fhir/StructureDefinition/Observation",
                        version: "4.0.1",
                        kind: "resource",
                        type: "Observation",
                    },
                ],
            };

            await fs.writeFile(path.join(packagePath, ".index.json"), JSON.stringify(indexContent));
            await touchFile(path.join(packagePath, "Patient.json"));
            await touchFile(path.join(packagePath, "Observation.json"));

            const packageJson: PackageJson = {
                name: "test.package",
                version: "1.0.0",
            };

            await processIndex(packagePath, packageJson, cache, () => {});

            // Check cache entries
            expect(cache.entries["http://hl7.org/fhir/StructureDefinition/Patient"]).toHaveLength(1);
            expect(cache.entries["http://hl7.org/fhir/StructureDefinition/Observation"]).toHaveLength(1);

            // Check reference manager
            expect(cache.referenceManager.size()).toBe(2);
        });

        test("should skip entries without URLs", async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "package");
            await fs.mkdir(packagePath, { recursive: true });

            const indexContent = {
                "index-version": 1,
                files: [
                    {
                        filename: "Example.json",
                        resourceType: "Patient",
                        id: "example",
                        // No URL
                    },
                ],
            };

            await fs.writeFile(path.join(packagePath, ".index.json"), JSON.stringify(indexContent));

            const packageJson: PackageJson = {
                name: "test.package",
                version: "1.0.0",
            };

            await processIndex(packagePath, packageJson, cache, () => {});

            expect(Object.keys(cache.entries)).toHaveLength(0);
            expect(cache.referenceManager.size()).toBe(0);
        });

        test("should handle missing index file gracefully", async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "package");
            await fs.mkdir(packagePath, { recursive: true });

            const packageJson: PackageJson = {
                name: "test.package",
                version: "1.0.0",
            };

            // Should not throw
            await processIndex(packagePath, packageJson, cache, () => {});

            expect(Object.keys(cache.entries)).toHaveLength(0);
        });
    });

    describe("loadPackage", () => {
        test("should scan a complete FHIR package", async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "test-package");
            await fs.mkdir(packagePath, { recursive: true });

            // Create package.json
            const packageJson = {
                name: "hl7.fhir.test",
                version: "1.0.0",
                canonical: "http://hl7.org/fhir/test",
                fhirVersions: ["4.0.1"],
            };

            await fs.writeFile(path.join(packagePath, "package.json"), JSON.stringify(packageJson));

            // Create .index.json
            const indexContent = {
                "index-version": 1,
                files: [
                    {
                        filename: "Patient.json",
                        resourceType: "StructureDefinition",
                        id: "Patient",
                        url: "http://hl7.org/fhir/StructureDefinition/Patient",
                    },
                ],
            };

            await fs.writeFile(path.join(packagePath, ".index.json"), JSON.stringify(indexContent));
            await touchFile(path.join(packagePath, "Patient.json"));

            await loadPackage(packagePath, cache, mkScanOptions());

            // Check package info
            expect(cache.packages["hl7.fhir.test"]).toBeDefined();
            expect(cache.packages["hl7.fhir.test"]?.id.version).toBe("1.0.0");
            expect(cache.packages["hl7.fhir.test"]?.canonical).toBe("http://hl7.org/fhir/test");

            // Check entries
            expect(cache.entries["http://hl7.org/fhir/StructureDefinition/Patient"]).toHaveLength(1);
        });

        test("should scan examples directory if present", async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "test-package");
            const examplesPath = path.join(packagePath, "examples");

            await fs.mkdir(packagePath, { recursive: true });
            await fs.mkdir(examplesPath, { recursive: true });

            // Package files
            await fs.writeFile(
                path.join(packagePath, "package.json"),
                JSON.stringify({ name: "test.package", version: "1.0.0" }),
            );

            await fs.writeFile(
                path.join(packagePath, ".index.json"),
                JSON.stringify({
                    "index-version": 1,
                    files: [
                        {
                            filename: "Profile.json",
                            resourceType: "StructureDefinition",
                            id: "profile",
                            url: "http://example.com/Profile",
                        },
                    ],
                }),
            );
            await touchFile(path.join(packagePath, "Profile.json"));

            // Examples files
            await fs.writeFile(
                path.join(examplesPath, ".index.json"),
                JSON.stringify({
                    "index-version": 1,
                    files: [
                        {
                            filename: "example.json",
                            resourceType: "Patient",
                            id: "example",
                            url: "http://example.com/Patient/example",
                        },
                    ],
                }),
            );
            await touchFile(path.join(examplesPath, "example.json"));

            await loadPackage(packagePath, cache, mkScanOptions());

            expect(cache.entries["http://example.com/Profile"]).toHaveLength(1);
            expect(cache.entries["http://example.com/Patient/example"]).toHaveLength(1);
        });

        test("should handle invalid package gracefully", async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "invalid-package");

            // Should not throw
            await loadPackage(packagePath, cache, mkScanOptions());

            expect(Object.keys(cache.packages)).toHaveLength(0);
        });
    });

    describe("loadPackage packageIndex modes", () => {
        const writeResource = (filePath: string, url: string) =>
            fs.writeFile(filePath, JSON.stringify({ resourceType: "StructureDefinition", url, kind: "resource" }));

        const writePackageJson = (packagePath: string) =>
            fs.writeFile(
                path.join(packagePath, "package.json"),
                JSON.stringify({ name: "test.package", version: "1.0.0" }),
            );

        test('"regenerate" ignores the shipped index and scans the directory', async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "pkg");
            await fs.mkdir(packagePath, { recursive: true });
            await writePackageJson(packagePath);

            // Valid index that points at Ghost.json; plus a real on-disk resource not in the index.
            await fs.writeFile(
                path.join(packagePath, ".index.json"),
                JSON.stringify({
                    "index-version": 1,
                    files: [
                        {
                            filename: "Ghost.json",
                            resourceType: "StructureDefinition",
                            id: "g",
                            url: "http://ex/Ghost",
                        },
                    ],
                }),
            );
            await touchFile(path.join(packagePath, "Ghost.json"));
            await writeResource(path.join(packagePath, "Real.json"), "http://ex/Real");

            await loadPackage(packagePath, cache, mkScanOptions({ packageIndexMode: "regenerate" }));

            expect(cache.entries["http://ex/Real"]).toHaveLength(1); // scanned from disk
            expect(cache.entries["http://ex/Ghost"]).toBeUndefined(); // shipped index ignored
        });

        test('"recover" falls back to a directory scan when the index is corrupt', async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "pkg");
            await fs.mkdir(packagePath, { recursive: true });
            await writePackageJson(packagePath);

            // Index references a file that does not exist on disk → "missing-files" corruption.
            await fs.writeFile(
                path.join(packagePath, ".index.json"),
                JSON.stringify({
                    "index-version": 1,
                    files: [
                        {
                            filename: "Missing.json",
                            resourceType: "StructureDefinition",
                            id: "m",
                            url: "http://ex/Missing",
                        },
                    ],
                }),
            );
            await writeResource(path.join(packagePath, "Real.json"), "http://ex/Real");

            await loadPackage(packagePath, cache, mkScanOptions({ packageIndexMode: "recover" }));

            expect(cache.entries["http://ex/Real"]).toHaveLength(1); // recovered via scan
            expect(cache.entries["http://ex/Missing"]).toBeUndefined();
        });

        test('"use" (default) does not recover a corrupt index and warns', async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "pkg");
            await fs.mkdir(packagePath, { recursive: true });
            await writePackageJson(packagePath);

            await fs.writeFile(
                path.join(packagePath, ".index.json"),
                JSON.stringify({
                    "index-version": 1,
                    files: [
                        {
                            filename: "Missing.json",
                            resourceType: "StructureDefinition",
                            id: "m",
                            url: "http://ex/Missing",
                        },
                    ],
                }),
            );
            await writeResource(path.join(packagePath, "Real.json"), "http://ex/Real");

            const warnings: string[] = [];
            const original = console.warn;
            console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
            try {
                await loadPackage(packagePath, cache, mkScanOptions());
            } finally {
                console.warn = original;
            }

            expect(cache.entries["http://ex/Real"]).toBeUndefined(); // no fallback scan in "use"
            expect(warnings.some((w) => w.includes("missing-files"))).toBe(true); // but it warns
        });

        test("valid empty index (files: []) is not treated as corruption", async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "pkg");
            await fs.mkdir(packagePath, { recursive: true });
            await writePackageJson(packagePath);

            await fs.writeFile(
                path.join(packagePath, ".index.json"),
                JSON.stringify({ "index-version": 1, files: [] }),
            );
            await writeResource(path.join(packagePath, "Real.json"), "http://ex/Real");

            await loadPackage(packagePath, cache, mkScanOptions({ packageIndexMode: "recover" }));

            // Empty-but-valid index → ok/count:0 → no recover, so the on-disk file is NOT scanned in.
            expect(cache.entries["http://ex/Real"]).toBeUndefined();
        });
    });

    describe("an index that is broken or cannot be read (FHIR-110)", () => {
        const writeResource = (filePath: string, url: string) =>
            fs.writeFile(filePath, JSON.stringify({ resourceType: "StructureDefinition", url, kind: "resource" }));
        const indexOf = (...files: [string, string][]) =>
            JSON.stringify({
                "index-version": 1,
                files: files.map(([filename, url]) => ({
                    filename,
                    resourceType: "StructureDefinition",
                    id: "x",
                    url,
                })),
            });
        // A package with a good index, and examples whose index names a file that is not there.
        const withBrokenExamples = async (): Promise<string> => {
            const packagePath = path.join(tempDir, "pkg");
            const examplesPath = path.join(packagePath, "examples");
            await fs.mkdir(examplesPath, { recursive: true });
            await fs.writeFile(
                path.join(packagePath, "package.json"),
                JSON.stringify({ name: "test.package", version: "1.0.0" }),
            );
            await fs.writeFile(path.join(packagePath, ".index.json"), indexOf(["Profile.json", "http://ex/Profile"]));
            await touchFile(path.join(packagePath, "Profile.json"));
            await fs.writeFile(
                path.join(examplesPath, ".index.json"),
                indexOf(["Listed.json", "http://ex/Listed"], ["Missing.json", "http://ex/Missing"]),
            );
            await writeResource(path.join(examplesPath, "Listed.json"), "http://ex/Listed");
            await writeResource(path.join(examplesPath, "Unlisted.json"), "http://ex/Unlisted");
            return packagePath;
        };
        const warned = async (act: () => Promise<unknown>): Promise<string[]> => {
            const warnings: string[] = [];
            const original = console.warn;
            console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
            try {
                await act();
            } finally {
                console.warn = original;
            }
            return warnings;
        };

        test('a broken index of examples, "use": what is there is kept, and it is said', async () => {
            const cache = createCacheRecord();
            const packagePath = await withBrokenExamples();
            const warnings = await warned(() => loadPackage(packagePath, cache, mkScanOptions()));

            expect(cache.entries["http://ex/Profile"]).toHaveLength(1);
            expect(cache.entries["http://ex/Listed"]).toHaveLength(1);
            expect(cache.entries["http://ex/Unlisted"]).toBeUndefined();
            expect(warnings.some((w) => w.includes("examples/.index.json") && w.includes("missing-files"))).toBe(true);
        });

        test('a broken index of examples, "recover": the folder is scanned and the report says so', async () => {
            const cache = createCacheRecord();
            const packagePath = await withBrokenExamples();
            const said: unknown[] = [];
            await warned(() =>
                loadPackage(
                    packagePath,
                    cache,
                    mkScanOptions({ packageIndexMode: "recover", report: (e) => said.push(e) }),
                ),
            );

            expect(cache.entries["http://ex/Profile"]).toHaveLength(1);
            expect(cache.entries["http://ex/Listed"]).toHaveLength(1);
            expect(cache.entries["http://ex/Unlisted"]).toHaveLength(1);
            expect(said).toEqual([
                {
                    kind: "index-recovery",
                    package: { name: "test.package", version: "1.0.0" },
                    reason: "missing-files",
                    recovered: 2,
                },
            ]);
        });

        test("an index that is there and cannot be read is an error, of the package and of its examples", async () => {
            // A folder under the name of the index: it exists, and reading it fails.
            const unreadable = async (where: "package" | "examples"): Promise<string> => {
                const packagePath = path.join(tempDir, `pkg-${where}`);
                const examplesPath = path.join(packagePath, "examples");
                await fs.mkdir(examplesPath, { recursive: true });
                await fs.writeFile(
                    path.join(packagePath, "package.json"),
                    JSON.stringify({ name: "test.package", version: "1.0.0" }),
                );
                await writeResource(path.join(packagePath, "Real.json"), "http://ex/Real");
                if (where === "package") {
                    await fs.mkdir(path.join(packagePath, ".index.json"));
                } else {
                    await fs.writeFile(path.join(packagePath, ".index.json"), indexOf(["Real.json", "http://ex/Real"]));
                    await fs.mkdir(path.join(examplesPath, ".index.json"));
                }
                return packagePath;
            };
            for (const where of ["package", "examples"] as const) {
                const packagePath = await unreadable(where);
                for (const packageIndexMode of ["use", "recover"] as const) {
                    const error = await loadPackage(
                        packagePath,
                        createCacheRecord(),
                        mkScanOptions({ packageIndexMode }),
                    ).then(
                        () => undefined,
                        (e) => e,
                    );
                    expect(error).toMatchObject({ code: "IO_FAILED" });
                    expect(String((error as Error).message)).toContain(".index.json");
                }
            }
        });

        test("no index at all is not an error: the folder is scanned", async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "pkg");
            await fs.mkdir(packagePath, { recursive: true });
            await fs.writeFile(
                path.join(packagePath, "package.json"),
                JSON.stringify({ name: "test.package", version: "1.0.0" }),
            );
            await writeResource(path.join(packagePath, "Real.json"), "http://ex/Real");
            await warned(() => loadPackage(packagePath, cache, mkScanOptions()));
            expect(cache.entries["http://ex/Real"]).toHaveLength(1);
        });

        test("the files of a package without an index are read by name, whatever order the disk lists them in", async () => {
            const shared = "http://ex/SharedFile";
            const packagePath = path.join(tempDir, "node_modules", "scanned.pkg");
            await fs.mkdir(packagePath, { recursive: true });
            await fs.writeFile(
                path.join(packagePath, "package.json"),
                JSON.stringify({ name: "scanned.pkg", version: "1.0.0" }),
            );
            const names = ["zz-last", "mm-middle", "aa-first", "kk", "bb", "yy", "cc", "xx", "dd", "ww"];
            for (const name of names) {
                await fs.writeFile(
                    path.join(packagePath, `${name}.json`),
                    JSON.stringify({ resourceType: "StructureDefinition", id: name, url: shared, version: "1.0.0" }),
                );
            }
            const cache = createCacheRecord();
            await loadPackagesIntoCache(cache, tempDir, mkScanOptions());
            // The entries of one url are kept in the order their files were read.
            const references = cache.referenceManager.getAllReferences();
            const read = (cache.entries[shared] ?? []).map((e) =>
                path.basename(references[e.id]?.filePath ?? "", ".json"),
            );
            expect(read).toEqual(names.toSorted());
        });

        test("packages are indexed by name, whatever order the disk lists them in", async () => {
            const shared = "http://ex/Shared";
            const nodeModules = path.join(tempDir, "node_modules");
            const names = ["zz.last", "mm.middle", "@scope/zz", "aa.first", "@scope/aa"];
            for (const name of names) {
                const packagePath = path.join(nodeModules, ...name.split("/"));
                await fs.mkdir(packagePath, { recursive: true });
                await fs.writeFile(path.join(packagePath, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
                await fs.writeFile(path.join(packagePath, ".index.json"), indexOf(["Shared.json", shared]));
                await touchFile(path.join(packagePath, "Shared.json"));
            }
            // The disk lists a folder in an order of its own (by hash on APFS and ext4, by
            // creation elsewhere); the names here are created against the alphabet.
            const cache = createCacheRecord();
            await loadPackagesIntoCache(cache, tempDir, mkScanOptions());
            expect(cache.entries[shared]?.map((e) => e.package?.name)).toEqual([
                "@scope/aa",
                "@scope/zz",
                "aa.first",
                "mm.middle",
                "zz.last",
            ]);
        });
    });

    describe("loadPackage with preprocessPackage hook", () => {
        test("should apply preprocessPackage hook to modify package.json in memory", async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "test-package");
            await fs.mkdir(packagePath, { recursive: true });

            // Create package.json with a typo in name
            await fs.writeFile(
                path.join(packagePath, "package.json"),
                JSON.stringify({
                    name: "test.packge", // typo
                    version: "1.0.0",
                    fhirVersions: ["4.0.1"],
                    dependencies: { "hl7.fhir.r4.core": "4.0.1" },
                }),
            );

            // Create .index.json
            await fs.writeFile(
                path.join(packagePath, ".index.json"),
                JSON.stringify({
                    "index-version": 1,
                    files: [
                        {
                            filename: "Patient.json",
                            resourceType: "StructureDefinition",
                            id: "Patient",
                            url: "http://example.com/Patient",
                        },
                    ],
                }),
            );

            // Patch that fixes the typo at the package phase
            const preprocessPackage: Partial<Patches> = {
                packageJson: [
                    (_pkg, packageJson) =>
                        packageJson.name === "test.packge" ? { ...packageJson, name: "test.package" } : undefined,
                ],
            };

            await loadPackage(packagePath, cache, mkScanOptions({ patches: preprocessPackage }));

            // Check that cache uses the fixed name
            expect(cache.packages["test.package"]).toBeDefined();
            expect(cache.packages["test.packge"]).toBeUndefined();
            expect(cache.packages["test.package"]?.id.name).toBe("test.package");
            // Check that packageJson in cache contains preprocessed data
            expect(cache.packages["test.package"]?.packageJson?.name).toBe("test.package");
        });

        test("should not modify original file on disk", async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "test-package");
            await fs.mkdir(packagePath, { recursive: true });

            const originalContent = {
                name: "original.name",
                version: "1.0.0",
                fhirVersions: ["4.0.1"],
                dependencies: { "hl7.fhir.r4.core": "4.0.1" },
            };

            await fs.writeFile(path.join(packagePath, "package.json"), JSON.stringify(originalContent));

            await fs.writeFile(
                path.join(packagePath, ".index.json"),
                JSON.stringify({
                    "index-version": 1,
                    files: [
                        {
                            filename: "Resource.json",
                            resourceType: "StructureDefinition",
                            id: "Resource",
                            url: "http://example.com/Resource",
                        },
                    ],
                }),
            );
            await touchFile(path.join(packagePath, "Resource.json"));

            const preprocessPackage: Partial<Patches> = {
                packageJson: [(_pkg, packageJson) => ({ ...packageJson, name: "modified.name" })],
            };

            await loadPackage(packagePath, cache, mkScanOptions({ patches: preprocessPackage }));

            // Cache should have modified name
            expect(cache.packages["modified.name"]).toBeDefined();
            // packageJson in cache should have preprocessed data
            expect(cache.packages["modified.name"]?.packageJson?.name).toBe("modified.name");

            // File on disk should remain unchanged
            const fileContent = JSON.parse(await fs.readFile(path.join(packagePath, "package.json"), "utf-8"));
            expect(fileContent.name).toBe("original.name");
        });
    });

    describe("loadPackagesIntoCache", () => {
        test("should scan directory with FHIR packages", async () => {
            const cache = createCacheRecord();
            const nodeModules = path.join(tempDir, "node_modules");
            const package1 = path.join(nodeModules, "package1");
            const package2 = path.join(nodeModules, "package2");

            await fs.mkdir(package1, { recursive: true });
            await fs.mkdir(package2, { recursive: true });

            // Package 1 - FHIR package
            await fs.writeFile(
                path.join(package1, "package.json"),
                JSON.stringify({ name: "fhir.package1", version: "1.0.0" }),
            );
            await fs.writeFile(
                path.join(package1, ".index.json"),
                JSON.stringify({
                    "index-version": 1,
                    files: [
                        {
                            filename: "Resource1.json",
                            resourceType: "StructureDefinition",
                            id: "Resource1",
                            url: "http://example.com/Resource1",
                        },
                    ],
                }),
            );
            await touchFile(path.join(package1, "Resource1.json"));

            // Package 2 - Regular package (no .index.json)
            await fs.writeFile(
                path.join(package2, "package.json"),
                JSON.stringify({ name: "regular.package", version: "1.0.0" }),
            );

            await loadPackagesIntoCache(cache, tempDir, mkScanOptions());

            expect(cache.packages["fhir.package1"]).toBeDefined();
            expect(cache.packages["regular.package"]).toBeDefined(); // All packages are registered now
            expect(cache.entries["http://example.com/Resource1"]).toHaveLength(1);
        });

        test("should scan scoped packages", async () => {
            const cache = createCacheRecord();
            const nodeModules = path.join(tempDir, "node_modules");
            const scopeDir = path.join(nodeModules, "@scope");
            const packageDir = path.join(scopeDir, "package");

            await fs.mkdir(packageDir, { recursive: true });

            await fs.writeFile(
                path.join(packageDir, "package.json"),
                JSON.stringify({ name: "@scope/package", version: "1.0.0" }),
            );
            await fs.writeFile(
                path.join(packageDir, ".index.json"),
                JSON.stringify({
                    "index-version": 1,
                    files: [
                        {
                            filename: "Scoped.json",
                            resourceType: "StructureDefinition",
                            id: "Scoped",
                            url: "http://example.com/Scoped",
                        },
                    ],
                }),
            );
            await touchFile(path.join(packageDir, "Scoped.json"));

            await loadPackagesIntoCache(cache, tempDir, mkScanOptions());

            expect(cache.packages["@scope/package"]).toBeDefined();
            expect(cache.entries["http://example.com/Scoped"]).toHaveLength(1);
        });
    });

    describe('a package that is there but cannot be read is not "no package"', () => {
        test("a package.json that is not JSON is PACKAGE_INVALID", async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "broken");
            await fs.mkdir(packagePath, { recursive: true });
            await fs.writeFile(path.join(packagePath, "package.json"), "{ not json");
            await expect(loadPackage(packagePath, cache, mkScanOptions())).rejects.toMatchObject({
                code: "PACKAGE_INVALID",
            });
        });

        test("a patch that fails on package.json is PACKAGE_INVALID", async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "patched");
            await fs.mkdir(packagePath, { recursive: true });
            await fs.writeFile(path.join(packagePath, "package.json"), JSON.stringify({ name: "p", version: "1.0.0" }));
            const patches = {
                packageJson: [
                    () => {
                        throw new Error("patch failed");
                    },
                ],
            } as unknown as Partial<Patches>;
            await expect(loadPackage(packagePath, cache, mkScanOptions({ patches }))).rejects.toMatchObject({
                code: "PACKAGE_INVALID",
            });
        });

        test("a resource file that cannot be parsed is skipped and said so in the report", async () => {
            const cache = createCacheRecord();
            const packagePath = path.join(tempDir, "no-index");
            await fs.mkdir(packagePath, { recursive: true });
            await fs.writeFile(path.join(packagePath, "package.json"), JSON.stringify({ name: "q", version: "1.0.0" }));
            await fs.writeFile(
                path.join(packagePath, "Good.json"),
                JSON.stringify({
                    resourceType: "StructureDefinition",
                    id: "Good",
                    url: "http://example.com/Good",
                }),
            );
            await fs.writeFile(path.join(packagePath, "Bad.json"), "{ not json");
            const entries: unknown[] = [];
            await loadPackage(packagePath, cache, mkScanOptions({ report: (e) => void entries.push(e) }));
            expect(cache.entries["http://example.com/Good"]).toHaveLength(1);
            expect(entries).toContainEqual(
                expect.objectContaining({ kind: "skipped", file: expect.stringContaining("Bad.json") }),
            );
        });
    });
});

describe("loadPackage: what it warns about a package without its core", () => {
    let tempDir: string;
    beforeEach(async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "scanner-core-"));
    });
    afterEach(async () => {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    });

    const warningOf = async (packageJson: Record<string, unknown>): Promise<string | undefined> => {
        const packagePath = path.join(tempDir, String(packageJson.name));
        await fs.mkdir(packagePath, { recursive: true });
        await fs.writeFile(path.join(packagePath, "package.json"), JSON.stringify(packageJson));
        await fs.writeFile(
            path.join(packagePath, ".index.json"),
            JSON.stringify({
                "index-version": 1,
                files: [{ filename: "P.json", resourceType: "StructureDefinition", id: "P", url: "http://ex/P" }],
            }),
        );
        await touchFile(path.join(packagePath, "P.json"));
        return loadPackage(packagePath, createCacheRecord(), mkScanOptions());
    };
    const guide = (dependencies?: Record<string, string>) => ({
        name: "example.guide",
        version: "1.0.0",
        fhirVersions: ["4.3.0"],
        ...(dependencies ? { dependencies } : {}),
    });

    test("the core of any FHIR version is a core: R4, R4B, R5", async () => {
        for (const core of ["hl7.fhir.r4.core", "hl7.fhir.r4b.core", "hl7.fhir.r5.core", "hl7.fhir.r10.core"]) {
            expect(await warningOf(guide({ [core]: "1.0.0" }))).toBeUndefined();
        }
    });

    test("the core itself needs no core", async () => {
        expect(
            await warningOf({ name: "hl7.fhir.r4b.core", version: "4.3.0", fhirVersions: ["4.3.0"] }),
        ).toBeUndefined();
    });

    test("another part of the specification is not its core, nor is a package named alike", async () => {
        const said = "example.guide: no core dependency";
        expect(await warningOf(guide())).toBe(said);
        for (const other of [
            "hl7.fhir.r4.examples",
            "hl7.fhir.r4b.expansions",
            "hl7.fhir.r4.corexml",
            "hl7.fhir.us.core",
            "hl7.fhir.r4.core.extra",
            "my.hl7.fhir.r4.core",
            "hl7.fhir.rx.core",
            "hl7.fhir.r.core",
        ]) {
            expect(await warningOf(guide({ [other]: "1.0.0" }))).toBe(said);
        }
    });
});

describe("readPatchedPackageJson: a patch that fails is the error of the package", () => {
    test("PACKAGE_INVALID with the cause, not a raw error", async () => {
        const { readPatchedPackageJson } = await import("../../../src/package");
        const { isFcmError } = await import("../../../src");
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fcm-patch-"));
        try {
            await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "p", version: "1.0.0" }));
            const patch = () => {
                throw new Error("patch failed");
            };
            const error = await readPatchedPackageJson(dir, [patch] as never, () => {}).catch((e) => e);
            expect(isFcmError(error, "PACKAGE_INVALID")).toBe(true);
            expect(((error as Error).cause as Error).message).toBe("patch failed");
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });
});
