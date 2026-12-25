import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
    chainManagers,
    createCanonicalManager,
    createMemoryManager,
    createResolver,
    createXverResolver,
    FcmError,
    isFcmError,
} from "../../src";

const PROFILE = "http://example.org/fhir/StructureDefinition/RevisionProfile";
const OTHER = "http://example.org/fhir/StructureDefinition/RevisionOther";
const sd = (url: string) => ({ resourceType: "StructureDefinition", id: url.split("/").pop(), url, version: "1.0.0" });

describe("revision(): a number that grows when the answers may have changed", () => {
    const tmpRoot = path.join(process.cwd(), "tmp", "revision-tests");
    let n = 0;
    const dir = () => path.join(tmpRoot, `wd-${++n}`);
    const localPackage = async (name: string, url: string): Promise<string> => {
        const folder = path.join(tmpRoot, name);
        await fs.mkdir(folder, { recursive: true });
        const id = url.split("/").pop() as string;
        await fs.writeFile(path.join(folder, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
        await fs.writeFile(
            path.join(folder, ".index.json"),
            JSON.stringify({
                "index-version": 1,
                files: [{ filename: `StructureDefinition-${id}.json`, resourceType: "StructureDefinition", id, url }],
            }),
        );
        await fs.writeFile(path.join(folder, `StructureDefinition-${id}.json`), JSON.stringify(sd(url)));
        return folder;
    };

    beforeAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(tmpRoot, { recursive: true });
    });
    afterAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    });

    test("the manager of installed packages: grows on init, a package added, destroy, flushCache — never on a question", async () => {
        const m = createCanonicalManager({ packages: [], workingDir: dir() });
        const seen: number[] = [m.revision()];
        const step = () => {
            seen.push(m.revision());
            return seen[seen.length - 1] as number;
        };
        await m.init();
        const built = step();
        expect(built).toBeGreaterThan(seen[0] as number);

        // A second init of a manager that is ready builds nothing.
        await m.init();
        expect(m.revision()).toBe(built);

        await m.addLocalPackage({
            name: "revision.one",
            version: "1.0.0",
            path: await localPackage("revision.one", PROFILE),
        });
        const added = step();
        expect(added).toBeGreaterThan(built);

        // Questions, answered or not, change nothing.
        await m.resolveEntry(PROFILE);
        await m.resolve(PROFILE);
        await m.searchEntries({ url: PROFILE });
        await m.packages();
        await m.resolveEntry(OTHER).catch(() => undefined);
        m.report();
        expect(m.revision()).toBe(added);

        await m.addLocalPackage({
            name: "revision.two",
            version: "1.0.0",
            path: await localPackage("revision.two", OTHER),
        });
        const second = step();
        expect(second).toBeGreaterThan(added);
        expect((await m.resolveEntry(OTHER)).package?.name).toBe("revision.two");

        await m.destroy();
        const dropped = step();
        expect(dropped).toBeGreaterThan(second);

        await m.init();
        const again = step();
        expect(again).toBeGreaterThan(dropped);

        await m.flushCache();
        expect(step()).toBeGreaterThan(again);
        expect([...seen].sort((a, b) => a - b)).toEqual(seen);
    });

    test("two managers count apart", async () => {
        const a = createCanonicalManager({ packages: [], workingDir: dir() });
        const b = createCanonicalManager({ packages: [], workingDir: dir() });
        await a.init();
        const before = b.revision();
        await a.destroy();
        await a.init();
        expect(b.revision()).toBe(before);
    });

    test("resources in memory never change: 0", async () => {
        const m = createMemoryManager([sd(PROFILE)]);
        expect(m.revision()).toBe(0);
        await m.init();
        await m.resolveEntry(PROFILE);
        await m.flushCache();
        await m.destroy();
        expect(m.revision()).toBe(0);
    });

    test("a resolver of your own: 0 unless it says its revision", async () => {
        const functions = {
            resolveEntry: async (url: string) => {
                throw new FcmError("NOT_FOUND", `Cannot resolve canonical URL: ${url}`);
            },
            read: async () => {
                throw new FcmError("INVALID_REFERENCE", "none");
            },
        };
        expect(createResolver(functions).revision()).toBe(0);
        let own = 3;
        const counted = createResolver({ ...functions, revision: () => own });
        expect(counted.revision()).toBe(3);
        own = 4;
        expect(counted.revision()).toBe(4);
    });

    test("the cross-version resolver: grows on flushCache", async () => {
        const xver = createXverResolver({ tables: {}, fhirVersion: "4.0.1", targetTypes: () => undefined });
        const before = xver.revision();
        await xver.flushCache();
        expect(xver.revision()).toBeGreaterThan(before);
    });

    test("a chain: grows when any of its managers does, and when the chain forgets its ids", async () => {
        let own = 0;
        const resolver = createResolver({
            resolveEntry: async (url) => {
                throw new FcmError("NOT_FOUND", `Cannot resolve canonical URL: ${url}`);
            },
            read: async () => {
                throw new FcmError("INVALID_REFERENCE", "none");
            },
            revision: () => own,
        });
        const disk = createCanonicalManager({ packages: [], workingDir: dir() });
        const chain = chainManagers(createMemoryManager([sd(PROFILE)]), resolver, disk);
        const start = chain.revision();
        await chain.init();
        const ready = chain.revision();
        expect(ready).toBeGreaterThan(start);

        own += 1;
        const afterResolver = chain.revision();
        expect(afterResolver).toBeGreaterThan(ready);

        await chain.addLocalPackage({
            name: "revision.chain",
            version: "1.0.0",
            path: await localPackage("revision.chain", OTHER),
        });
        const afterPackage = chain.revision();
        expect(afterPackage).toBeGreaterThan(afterResolver);

        await chain.resolveEntry(PROFILE);
        await chain.resolveEntry(OTHER);
        expect(chain.revision()).toBe(afterPackage);

        // A chain of managers that do not count (memory only) still says it forgot its ids.
        const memory = chainManagers(createMemoryManager([sd(PROFILE)]));
        await memory.init();
        const held = memory.revision();
        await memory.flushCache();
        expect(memory.revision()).toBeGreaterThan(held);
        await memory.init();
        await memory.destroy();
        expect(memory.revision()).toBeGreaterThan(held + 1);
    });

    test("Config.resources and Config.resolvers: the manager given back counts through the chain", async () => {
        const m = createCanonicalManager({ packages: [], workingDir: dir(), resources: [sd(PROFILE)] });
        await m.init();
        const ready = m.revision();
        await m.addLocalPackage({
            name: "revision.cfg",
            version: "1.0.0",
            path: await localPackage("revision.cfg", OTHER),
        });
        expect(m.revision()).toBeGreaterThan(ready);
        expect((await m.resolveEntry(OTHER)).package?.name).toBe("revision.cfg");
    });

    test("a manager written by hand without revision() is refused by the chain, by name", () => {
        const { revision: _gone, ...old } = createMemoryManager([sd(PROFILE)]);
        let error: unknown;
        try {
            chainManagers(createMemoryManager([sd(OTHER)]), old as never);
        } catch (e) {
            error = e;
        }
        expect(isFcmError(error, "INVALID_CONFIG")).toBe(true);
        expect((error as Error).message).toContain("manager 1 has no revision()");
    });
});
