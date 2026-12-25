import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createCanonicalManager } from "../../../src";
import type { Config } from "../../../src/types";

// The record kept on disk (FHIR-110): which settings make another record, and when a record
// that is there is not the one to read.

const URL_A = "http://example.org/fhir/StructureDefinition/RecordA";

describe("the record on disk", () => {
    const tmpRoot = path.join(process.cwd(), "tmp", "cache-record-tests");
    let n = 0;
    const dir = () => path.join(tmpRoot, `wd-${++n}`);
    let folder = "";

    beforeAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        folder = path.join(tmpRoot, "record.a");
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(path.join(folder, "package.json"), JSON.stringify({ name: "record.a", version: "1.0.0" }));
        await fs.writeFile(
            path.join(folder, ".index.json"),
            JSON.stringify({
                "index-version": 1,
                files: [
                    {
                        filename: "StructureDefinition-RecordA.json",
                        resourceType: "StructureDefinition",
                        id: "RecordA",
                        url: URL_A,
                        version: "1.0.0",
                    },
                ],
            }),
        );
        await fs.writeFile(
            path.join(folder, "StructureDefinition-RecordA.json"),
            JSON.stringify({ resourceType: "StructureDefinition", id: "RecordA", url: URL_A, version: "1.0.0" }),
        );
    });
    afterAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    });

    const records = (workingDir: string): string[] => readdirSync(workingDir).filter((f) => /^[0-9a-f]{64}$/.test(f));
    const built = async (workingDir: string, config: Partial<Config> = {}) => {
        const m = createCanonicalManager({ packages: [], workingDir, ...config });
        await m.init();
        await m.addLocalPackage({ name: "record.a", version: "1.0.0", path: folder });
        return m;
    };
    // The record with the package in it, and the version it says the definition has.
    const recordOf = async (workingDir: string): Promise<{ file: string; data: any }> => {
        for (const key of records(workingDir)) {
            const file = path.join(workingDir, key, "index.v2.json");
            const data = JSON.parse(await fs.readFile(file, "utf8"));
            if (data.entries?.[URL_A]) return { file, data };
        }
        throw new Error("no record with the package");
    };
    const versionSeen = async (workingDir: string, config: Partial<Config> = {}): Promise<string | undefined> => {
        const m = await built(workingDir, config);
        const version = (await m.resolveEntry(URL_A)).version;
        await m.destroy();
        return version;
    };
    // What a later manager answers when it reads the record instead of the package.
    const mark = async (workingDir: string): Promise<void> => {
        const { file, data } = await recordOf(workingDir);
        for (const entry of data.entries[URL_A]) entry.version = "from-the-record";
        await fs.writeFile(file, JSON.stringify(data));
    };

    test("the same packages under another registry, index mode or local-dependency setting are another record", async () => {
        const workingDir = dir();
        await (await built(workingDir)).destroy();
        const one = records(workingDir).length;

        // The same settings: the same records.
        await (await built(workingDir)).destroy();
        expect(records(workingDir).length).toBe(one);

        await (await built(workingDir, { registry: "https://other.test/pkgs" })).destroy();
        const two = records(workingDir).length;
        expect(two).toBeGreaterThan(one);

        await (await built(workingDir, { packageIndex: "regenerate" })).destroy();
        const three = records(workingDir).length;
        expect(three).toBeGreaterThan(two);

        await (await built(workingDir, { skipLocalDependencyInstall: true })).destroy();
        expect(records(workingDir).length).toBeGreaterThan(three);
    });

    test("who asks the registry is not in the key, and not in the record", async () => {
        const workingDir = dir();
        await (await built(workingDir, { registry: "https://other.test/pkgs/" })).destroy();
        const before = records(workingDir).toSorted();
        await (await built(workingDir, { registry: "https://someone:s3cret-token@other.test/pkgs/" })).destroy();
        expect(records(workingDir).toSorted()).toEqual(before);
        // A token given in the query or the fragment of the address is not in the key either.
        await (
            await built(workingDir, { registry: "https://other.test/pkgs/?token=s3cret-query#s3cret-frag" })
        ).destroy();
        expect(records(workingDir).toSorted()).toEqual(before);
        for (const key of before) {
            const record = await fs.readFile(path.join(workingDir, key, "index.v2.json"), "utf8");
            expect(record).not.toContain("s3cret");
        }
    });

    test("the dependencies of a local package are in the key in the order they are installed in", async () => {
        const workingDir = dir();
        const withDependencies = async (dependencies: string[]) => {
            const m = createCanonicalManager({ packages: [], workingDir, skipLocalDependencyInstall: true });
            await m.init();
            await m.addLocalPackage({ name: "record.a", version: "1.0.0", path: folder, dependencies });
            await m.destroy();
            return records(workingDir).length;
        };
        const one = await withDependencies(["dep.one@1.0.0", "dep.two@1.0.0"]);
        expect(await withDependencies(["dep.one@1.0.0", "dep.two@1.0.0"])).toBe(one);
        // Installed in another order the first of two versions of one package may be another.
        expect(await withDependencies(["dep.two@1.0.0", "dep.one@1.0.0"])).toBeGreaterThan(one);
    });

    test("a registry named and empty is an error, not the default registry", () => {
        for (const registry of ["", "   "]) {
            let error: unknown;
            try {
                createCanonicalManager({ packages: [], workingDir: dir(), registry });
            } catch (e) {
                error = e;
            }
            expect(error).toMatchObject({ code: "INVALID_CONFIG" });
        }
    });

    test("a registry that is not a url is an error of the configuration", async () => {
        const m = createCanonicalManager({ packages: [], workingDir: dir(), registry: "not a url" });
        await expect(m.init()).rejects.toMatchObject({ code: "INVALID_CONFIG" });
    });

    test("a record is read while the lock file beside it is the one it was written with — none included", async () => {
        const workingDir = dir();
        expect(await versionSeen(workingDir)).toBe("1.0.0");

        // No lock file then, none now: the record is the one to read.
        await mark(workingDir);
        expect(await versionSeen(workingDir)).toBe("from-the-record");

        // A lock file appeared: the folder is not what the record describes — built again.
        const { file } = await recordOf(workingDir);
        const lock = path.join(path.dirname(file), "node", "bun.lock");
        await fs.writeFile(lock, "{}");
        expect(await versionSeen(workingDir)).toBe("1.0.0");

        // Written beside this lock file, read beside it.
        await mark(workingDir);
        expect(await versionSeen(workingDir)).toBe("from-the-record");

        // Another lock file, then none: built again each time.
        await fs.writeFile(lock, '{ "other": true }');
        expect(await versionSeen(workingDir)).toBe("1.0.0");
        await mark(workingDir);
        await fs.rm(lock);
        expect(await versionSeen(workingDir)).toBe("1.0.0");
    });
});
