import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { createCanonicalManager } from "../../../src";
import { tarOf } from "../../utils";

// No network: the catalog and the .tgz come from a fetch written here; the package is
// installed from the downloaded file by the package manager, as addTgzPackage does.

const CATALOG = "https://catalog.test/packages";
const PROFILE = "http://example.org/fhir/StructureDefinition/FetchedProfile";

const packageTgz = (name: string, version: string, url: string, fhirVersions = ["4.0.1"]): Uint8Array =>
    gzipSync(
        tarOf({
            "package/package.json": JSON.stringify({ name, version, fhirVersions }),
            "package/.index.json": JSON.stringify({
                "index-version": 1,
                files: [
                    {
                        filename: "StructureDefinition-FetchedProfile.json",
                        resourceType: "StructureDefinition",
                        id: "FetchedProfile",
                        url,
                        version,
                        kind: "resource",
                        type: "Patient",
                    },
                ],
            }),
            "package/StructureDefinition-FetchedProfile.json": JSON.stringify({
                resourceType: "StructureDefinition",
                id: "FetchedProfile",
                url,
                version,
                type: "Patient",
            }),
        }),
    );

type Served = {
    catalog: Record<string, unknown[]>;
    files: Record<string, Uint8Array>;
    catalogDown?: boolean;
    onFile?: (url: string) => void;
};
const server = (served: Served) => {
    const requests: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        requests.push(url);
        if (url.startsWith(`${CATALOG}/catalog?canonical=`)) {
            if (served.catalogDown) return new Response("busy", { status: 503 });
            const canonical = decodeURIComponent(url.slice(`${CATALOG}/catalog?canonical=`.length));
            return new Response(JSON.stringify(served.catalog[canonical] ?? []), { status: 200 });
        }
        served.onFile?.(url);
        const bytes = served.files[url];
        return bytes ? new Response(bytes, { status: 200 }) : new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;
    return { fetch: fakeFetch, requests };
};

describe("resolveMissing", () => {
    // Relative, as the other manager tests: the cache path is joined with process.cwd().
    const tmpRoot = path.join("tmp", "resolve-missing-tests");
    let n = 0;
    const dir = () => path.join(tmpRoot, `wd-${++n}`);

    beforeAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(tmpRoot, { recursive: true });
    });
    afterAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    });

    const twoVersions = (): Served => ({
        catalog: {
            [PROFILE]: [
                {
                    name: "example.fetched",
                    version: "1.0.0",
                    fhirVersion: "4.0.1",
                    url: "https://cdn.test/f-1.0.0.tgz",
                },
                {
                    name: "example.fetched",
                    version: "2.0.0",
                    fhirVersion: "4.0.1",
                    url: "https://cdn.test/f-2.0.0.tgz",
                },
                { name: "example.r5only", version: "9.0.0", fhirVersion: "5.0.0", url: "https://cdn.test/r5.tgz" },
                { name: "hl7.fhir.r4.core", version: "4.0.1", fhirVersion: "4.0.1", url: "https://cdn.test/core.tgz" },
            ],
        },
        files: {
            "https://cdn.test/f-1.0.0.tgz": packageTgz("example.fetched", "1.0.0", PROFILE),
            "https://cdn.test/f-2.0.0.tgz": packageTgz("example.fetched", "2.0.0", PROFILE),
        },
    });

    test("without resolveMissing nothing is asked: the url is not resolved", async () => {
        const s = server(twoVersions());
        const original = globalThis.fetch;
        globalThis.fetch = s.fetch;
        try {
            const m = createCanonicalManager({ packages: [], workingDir: dir() });
            await m.init();
            await expect(m.resolveEntry(PROFILE)).rejects.toThrow("Cannot resolve canonical URL");
        } finally {
            globalThis.fetch = original;
        }
        expect(s.requests).toEqual([]);
    });

    test("with it: the latest package of this FHIR version is installed and the url resolves", async () => {
        const s = server(twoVersions());
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        const entry = await m.resolveEntry(PROFILE);
        expect(entry.package).toEqual({ name: "example.fetched", version: "2.0.0" });
        expect(s.requests).toEqual([
            `${CATALOG}/catalog?canonical=${encodeURIComponent(PROFILE)}`,
            "https://cdn.test/f-2.0.0.tgz",
        ]);
        expect(m.report()).toContainEqual({
            kind: "fetched",
            url: PROFILE,
            package: { name: "example.fetched", version: "2.0.0" },
            from: "catalog",
        });
        // Resolved again from the index: nothing more is asked.
        await m.resolveEntry(PROFILE);
        expect(s.requests).toHaveLength(2);
    });

    test("a package fetched is a new revision; a question it does not answer changes nothing kept", async () => {
        const s = server(twoVersions());
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        const before = m.revision();
        await m.resolveEntry(PROFILE);
        const fetchedAt = m.revision();
        expect(fetchedAt).toBeGreaterThan(before);
        // Answered from the index now: the same revision.
        await m.resolveEntry(PROFILE);
        expect(m.revision()).toBe(fetchedAt);
        // The catalog has nothing for this one: nothing is installed, nothing changes.
        await expect(m.resolveEntry(`${PROFILE}-absent`)).rejects.toThrow("Cannot resolve canonical URL");
        expect(m.revision()).toBe(fetchedAt);
    });

    test("a package fetched and taken back is not the index in place: fetched again for a url it has, it answers", async () => {
        const OTHER = `${PROFILE}-other`;
        const entry = {
            name: "example.fetched",
            version: "1.0.0",
            fhirVersion: "4.0.1",
            url: "https://cdn.test/f-1.0.0.tgz",
        };
        const s = server({
            catalog: { [OTHER]: [entry], [PROFILE]: [entry] },
            files: { "https://cdn.test/f-1.0.0.tgz": packageTgz("example.fetched", "1.0.0", PROFILE) },
        });
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        // The catalog names a package that does not have the url: installed, asked, taken back.
        await expect(m.resolveEntry(OTHER)).rejects.toThrow("Cannot resolve canonical URL");
        expect(await m.packages()).toEqual([]);
        expect((await m.resolveEntry(PROFILE)).package).toEqual({ name: "example.fetched", version: "1.0.0" });
    });

    test("a download that fails: the next version is tried", async () => {
        const served = twoVersions();
        delete served.files["https://cdn.test/f-2.0.0.tgz"];
        const s = server(served);
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        expect((await m.resolveEntry(PROFILE)).package?.version).toBe("1.0.0");
    });

    test("found nowhere: an error, and the catalog is not asked twice", async () => {
        const s = server({ catalog: {}, files: {} });
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        await expect(m.resolveEntry(PROFILE)).rejects.toThrow("Cannot resolve canonical URL");
        await expect(m.resolveEntry(PROFILE)).rejects.toThrow("Cannot resolve canonical URL");
        expect(s.requests).toHaveLength(1);
    });

    test("maxInstalls 0: nothing is downloaded", async () => {
        const s = server(twoVersions());
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch, maxInstalls: 0 },
        });
        await m.init();
        await expect(m.resolveEntry(PROFILE)).rejects.toThrow();
        // Nothing can be installed, so the catalog is not asked either.
        expect(s.requests).toEqual([]);
    });

    test("only another FHIR version or the core: nothing is installed", async () => {
        const served = twoVersions();
        served.catalog[PROFILE] = (served.catalog[PROFILE] as Array<{ name: string }>).filter(
            (e) => e.name === "example.r5only" || e.name === "hl7.fhir.r4.core",
        );
        const s = server(served);
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        await expect(m.resolveEntry(PROFILE)).rejects.toThrow();
        expect(s.requests.filter((u) => u.endsWith(".tgz"))).toEqual([]);
    });

    test("a relative or non-http url is never looked for", async () => {
        const s = server(twoVersions());
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        await expect(m.resolveEntry("Patient")).rejects.toThrow();
        await expect(m.resolveEntry("urn:uuid:1")).rejects.toThrow();
        expect(s.requests).toEqual([]);
    });

    const missingDir = (wd: string) => path.join(wd, "resolve-missing");
    // An archive is named <name>-<version>-<digest of its bytes>[-n].tgz; the digest is left out here.
    const filesIn = async (d: string) =>
        (await fs.readdir(d).catch(() => [] as string[]))
            .map((f) => f.replace(/-[0-9a-f]{16}(-\d+)?\.tgz$/, ".tgz"))
            .sort();
    const digestOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const fetched = (m: { report(): unknown[] }) =>
        m.report().filter((e) => (e as { kind: string }).kind === "fetched");

    test("a version asked for: that version is installed, and the answer passes the filters", async () => {
        const s = server(twoVersions());
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        const entry = await m.resolveEntry(PROFILE, { version: "1.0.0" });
        expect(entry.package).toEqual({ name: "example.fetched", version: "1.0.0" });
        expect(s.requests.filter((u) => u.endsWith(".tgz"))).toEqual(["https://cdn.test/f-1.0.0.tgz"]);
    });

    test("a version nobody has: an error, nothing kept or reported, and the url without a version still resolves", async () => {
        const s = server(twoVersions());
        const wd = dir();
        const m = createCanonicalManager({
            packages: [],
            workingDir: wd,
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        await expect(m.resolveEntry(PROFILE, { version: "3.0.0" })).rejects.toThrow();
        expect(fetched(m)).toEqual([]);
        expect(await filesIn(missingDir(wd))).toEqual([]);
        expect(await m.searchEntries({ url: PROFILE })).toEqual([]);
        // The miss was of that version only.
        expect((await m.resolveEntry(PROFILE)).package?.version).toBe("2.0.0");
        expect(fetched(m)).toHaveLength(1);
    });

    test("with a source context: the catalog is asked once and one package installed", async () => {
        const s = server(twoVersions());
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        const entry = await m.resolveEntry(PROFILE, {
            sourceContext: { package: { name: "example.user", version: "1.0.0" } },
        });
        expect(entry.package?.version).toBe("2.0.0");
        expect(s.requests.filter((u) => u.includes("/catalog?"))).toHaveLength(1);
        expect(s.requests.filter((u) => u.endsWith(".tgz"))).toHaveLength(1);
        expect(fetched(m)).toHaveLength(1);
    });

    test("a package that is not the one the catalog named is not installed, and its file is not kept", async () => {
        const served = twoVersions();
        // Another name with the same version: the name alone tells it apart.
        served.files["https://cdn.test/f-2.0.0.tgz"] = packageTgz("example.other", "2.0.0", PROFILE);
        const s = server(served);
        const wd = dir();
        const m = createCanonicalManager({
            packages: [],
            workingDir: wd,
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        const entry = await m.resolveEntry(PROFILE);
        expect(entry.package).toEqual({ name: "example.fetched", version: "1.0.0" });
        expect(await filesIn(missingDir(wd))).toEqual(["example.fetched-1.0.0.tgz"]);
        expect((await m.packages()).map((p) => p.name)).not.toContain("example.other");
        expect(fetched(m)).toEqual([
            { kind: "fetched", url: PROFILE, package: { name: "example.fetched", version: "1.0.0" }, from: "catalog" },
        ]);
    });

    test("a package of another version than the catalog named is not installed", async () => {
        const served = twoVersions();
        served.files["https://cdn.test/f-2.0.0.tgz"] = packageTgz("example.fetched", "2.0.1", PROFILE);
        const s = server(served);
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        expect((await m.resolveEntry(PROFILE)).package?.version).toBe("1.0.0");
        expect((await m.packages()).map((p) => `${p.name}#${p.version}`)).not.toContain("example.fetched#2.0.1");
    });

    test("a broken archive is skipped and not kept", async () => {
        const served = twoVersions();
        served.files["https://cdn.test/f-2.0.0.tgz"] = gzipSync(new TextEncoder().encode("not a tar"));
        const s = server(served);
        const wd = dir();
        const m = createCanonicalManager({
            packages: [],
            workingDir: wd,
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        expect((await m.resolveEntry(PROFILE)).package?.version).toBe("1.0.0");
        expect(await filesIn(missingDir(wd))).toEqual(["example.fetched-1.0.0.tgz"]);
    });

    test("a package of another FHIR version inside, or a catalog entry without one, is not taken", async () => {
        const served = twoVersions();
        // The package holds the url, but says it is for FHIR 5.0.
        served.files["https://cdn.test/f-2.0.0.tgz"] = packageTgz("example.fetched", "2.0.0", PROFILE, ["5.0.0"]);
        served.catalog[PROFILE] = [
            ...(served.catalog[PROFILE] as unknown[]),
            { name: "example.noversion", version: "9.9.9", url: "https://cdn.test/nv.tgz" },
        ];
        const s = server(served);
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        expect((await m.resolveEntry(PROFILE)).package?.version).toBe("1.0.0");
        expect((await m.packages()).map((p) => `${p.name}#${p.version}`)).not.toContain("example.fetched#2.0.0");
        expect(s.requests).not.toContain("https://cdn.test/nv.tgz");
    });

    test("two questions at once: one catalog request, one install, one report", async () => {
        const s = server(twoVersions());
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch, maxInstalls: 1 },
        });
        await m.init();
        const [a, b] = await Promise.all([m.resolveEntry(PROFILE), m.resolveEntry(PROFILE)]);
        expect(a.package?.version).toBe("2.0.0");
        expect(b.package?.version).toBe("2.0.0");
        expect(s.requests).toHaveLength(2);
        expect(fetched(m)).toHaveLength(1);
    });

    test("a reader during an install waits for it instead of failing", async () => {
        const served = twoVersions();
        const s = server(served);
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        // Asked while the package is being downloaded, before the index is rebuilt.
        let searching: Promise<unknown[]> | undefined;
        served.onFile = () => {
            searching ??= m.searchEntries({ url: PROFILE });
        };
        await m.resolveEntry(PROFILE);
        expect(searching).toBeDefined();
        expect(await searching).toHaveLength(1);
    });

    test("a failed download costs one of maxInstalls", async () => {
        const served = twoVersions();
        delete served.files["https://cdn.test/f-2.0.0.tgz"];
        const s = server(served);
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch, maxInstalls: 1 },
        });
        await m.init();
        await expect(m.resolveEntry(PROFILE)).rejects.toThrow();
        expect(s.requests.filter((u) => u.endsWith(".tgz"))).toEqual(["https://cdn.test/f-2.0.0.tgz"]);
    });

    test("an absence is remembered until the cache is flushed, and then asked again", async () => {
        const served: Served = { catalog: {}, files: {} };
        const s = server(served);
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        await expect(m.resolveEntry(PROFILE)).rejects.toThrow();

        // The catalog has it now; the manager still remembers that it had not.
        Object.assign(served, twoVersions());
        const asked = s.requests.length;
        await expect(m.resolveEntry(PROFILE)).rejects.toThrow();
        expect(s.requests.length).toBe(asked);

        await m.flushCache();
        await m.init();
        expect((await m.resolveEntry(PROFILE)).package?.version).toBe("2.0.0");
    });

    test("a flush does not give maxInstalls back", async () => {
        const served = twoVersions();
        const file = served.files["https://cdn.test/f-2.0.0.tgz"] as Uint8Array;
        delete served.files["https://cdn.test/f-2.0.0.tgz"];
        const s = server(served);
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch, maxInstalls: 1 },
        });
        await m.init();
        await expect(m.resolveEntry(PROFILE)).rejects.toThrow();

        served.files["https://cdn.test/f-2.0.0.tgz"] = file;
        await m.flushCache();
        await m.init();
        await expect(m.resolveEntry(PROFILE)).rejects.toThrow();
        expect(s.requests.filter((u) => u.endsWith(".tgz")).length).toBe(1);
    });

    test("a catalog that does not answer is not remembered as an absence", async () => {
        const served = twoVersions();
        served.catalogDown = true;
        const s = server(served);
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        await expect(m.resolveEntry(PROFILE)).rejects.toThrow();
        served.catalogDown = false;
        expect((await m.resolveEntry(PROFILE)).package?.version).toBe("2.0.0");
    });

    test("a download that failed is not remembered as an absence; the failure is in report()", async () => {
        const served = twoVersions();
        const files = { ...served.files };
        served.files = {};
        const s = server(served);
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        await expect(m.resolveEntry(PROFILE)).rejects.toThrow();
        const failed = m.report().filter((e) => e.kind === "fetch-failed");
        expect(failed.map((e) => (e as { reason: string }).reason)).toEqual([
            "https://cdn.test/f-2.0.0.tgz: HTTP 404",
            "https://cdn.test/f-1.0.0.tgz: HTTP 404",
        ]);
        served.files = files;
        expect((await m.resolveEntry(PROFILE)).package?.version).toBe("2.0.0");
    });

    test("an archive that cannot be read (a broken gzip) is a failed download, not an absence", async () => {
        const served = twoVersions();
        const files = { ...served.files };
        served.files = {
            "https://cdn.test/f-2.0.0.tgz": new Uint8Array([1, 2, 3]),
            "https://cdn.test/f-1.0.0.tgz": new Uint8Array([4, 5, 6]),
        };
        const s = server(served);
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        await expect(m.resolveEntry(PROFILE)).rejects.toThrow();
        const failed = m.report().filter((e) => e.kind === "fetch-failed");
        expect(failed.map((e) => (e as { reason: string }).reason)).toEqual([
            "https://cdn.test/f-2.0.0.tgz: not a readable package archive",
            "https://cdn.test/f-1.0.0.tgz: not a readable package archive",
        ]);
        served.files = files;
        expect((await m.resolveEntry(PROFILE)).package?.version).toBe("2.0.0");
    });

    test("a catalog that does not answer, or answers with no list, is in report()", async () => {
        const served = twoVersions();
        served.catalogDown = true;
        const s = server(served);
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        await expect(m.resolveEntry(PROFILE)).rejects.toThrow();
        expect(m.report().filter((e) => e.kind === "fetch-failed")).toEqual([
            { kind: "fetch-failed", url: PROFILE, reason: "catalog: HTTP 503" },
        ]);
    });

    test("maxInstalls running out is in report()", async () => {
        const served = twoVersions();
        delete served.files["https://cdn.test/f-2.0.0.tgz"];
        const s = server(served);
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch, maxInstalls: 1 },
        });
        await m.init();
        await expect(m.resolveEntry(PROFILE)).rejects.toThrow();
        const reasons = m
            .report()
            .filter((e) => e.kind === "fetch-failed")
            .map((e) => (e as { reason: string }).reason);
        expect(reasons).toContain("maxInstalls reached");
    });

    test("the core is taken from the catalog only with allowCore", async () => {
        const coreOnly = (): Served => {
            const served = twoVersions();
            served.catalog[PROFILE] = (served.catalog[PROFILE] as Array<{ name: string }>).filter(
                (e) => e.name === "hl7.fhir.r4.core",
            );
            return served;
        };
        const without = server(coreOnly());
        const m1 = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: without.fetch },
        });
        await m1.init();
        await expect(m1.resolveEntry(PROFILE)).rejects.toThrow();
        expect(without.requests.filter((u) => u.endsWith(".tgz"))).toEqual([]);

        const withCore = server(coreOnly());
        const m2 = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: withCore.fetch, allowCore: true },
        });
        await m2.init();
        await expect(m2.resolveEntry(PROFILE)).rejects.toThrow();
        expect(withCore.requests.filter((u) => u.endsWith(".tgz"))).toEqual(["https://cdn.test/core.tgz"]);
    });

    test("every part of the specification is taken only with allowCore, a package named alike always", async () => {
        const only = (name: string): Served => ({
            catalog: {
                [PROFILE]: [{ name, version: "4.0.1", fhirVersion: "4.0.1", url: "https://cdn.test/part.tgz" }],
            },
            files: { "https://cdn.test/part.tgz": packageTgz(name, "4.0.1", PROFILE) },
        });
        const asked = async (name: string, allowCore?: boolean) => {
            const s = server(only(name));
            const m = createCanonicalManager({
                packages: [],
                workingDir: dir(),
                resolveMissing: {
                    catalog: CATALOG,
                    fhirVersion: "4.0.1",
                    fetch: s.fetch,
                    ...(allowCore === undefined ? {} : { allowCore }),
                },
            });
            await m.init();
            const answered = await m.resolveEntry(PROFILE).then(
                (entry) => entry.package?.name,
                () => undefined,
            );
            return { answered, downloads: s.requests.filter((u) => u.endsWith(".tgz")) };
        };

        // hl7.fhir.r4.examples holds every definition of the core, and the catalog names it for them.
        for (const part of [
            "hl7.fhir.r4.core",
            "hl7.fhir.r4.corexml",
            "hl7.fhir.r4.elements",
            "hl7.fhir.r4.examples",
            "hl7.fhir.r4.expansions",
            "hl7.fhir.r4.search",
            "hl7.fhir.r4b.examples",
            // the whole shape is the specification's: a part it has not published yet too
            "hl7.fhir.r7.guide",
        ]) {
            expect(await asked(part)).toEqual({ answered: undefined, downloads: [] });
            expect(await asked(part, false)).toEqual({ answered: undefined, downloads: [] });
        }
        expect(await asked("hl7.fhir.r4.examples", true)).toEqual({
            answered: "hl7.fhir.r4.examples",
            downloads: ["https://cdn.test/part.tgz"],
        });
        for (const guide of [
            "hl7.fhir.us.core",
            "hl7.fhir.rdsuwearme",
            "hl7.fhir.r.examples",
            "hl7.fhir.r4.core.extra",
            "x.hl7.fhir.r4.core",
        ]) {
            expect(await asked(guide)).toEqual({ answered: guide, downloads: ["https://cdn.test/part.tgz"] });
        }
    });

    test("a source context orders what passes the filters; it does not replace them", async () => {
        const s = server(twoVersions());
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        expect((await m.resolveEntry(PROFILE)).package?.version).toBe("2.0.0");
        const sourceContext = { package: { name: "example.fetched", version: "2.0.0" } };
        const before = s.requests.length;
        // Version 1.0.0 is asked for: the context package (2.0.0) does not answer it.
        await expect(m.resolveEntry(PROFILE, { sourceContext, version: "1.0.0" })).rejects.toThrow();
        // Another package is asked for: the context package does not answer it either.
        await expect(m.resolveEntry(PROFILE, { sourceContext, package: "other" })).rejects.toThrow();
        // Without filters the context still finds its own entry, and nothing is asked.
        expect((await m.resolveEntry(PROFILE, { sourceContext })).package?.version).toBe("2.0.0");
        expect(s.requests.length).toBeGreaterThanOrEqual(before);
        expect(s.requests.slice(before).filter((u) => u.endsWith(".tgz"))).toEqual([]);
    });

    test("among entries that pass the filters, the one of the context package comes first", async () => {
        const wd = dir();
        await fs.mkdir(wd, { recursive: true });
        const m = createCanonicalManager({ packages: [], workingDir: wd });
        await m.init();
        for (const name of ["example.a", "example.b"]) {
            const file = path.resolve(path.join(wd, `${name}.tgz`));
            await fs.writeFile(file, packageTgz(name, "1.0.0", PROFILE));
            await m.addTgzPackage({ archivePath: file });
        }
        for (const name of ["example.a", "example.b"]) {
            const sourceContext = { package: { name, version: "1.0.0" } };
            expect((await m.resolveEntry(PROFILE, { sourceContext })).package?.name).toBe(name);
        }
        // A context in another version of the package is not its own package.
        const other = { package: { name: "example.b", version: "9.0.0" } };
        const first = (await m.resolveEntry(PROFILE)).package?.name ?? "";
        expect((await m.resolveEntry(PROFILE, { sourceContext: other })).package?.name).toBe(first);
    });

    test("another version of a package already installed is not installed over it; nothing installed before is lost", async () => {
        const s = server(twoVersions());
        const wd = dir();
        const m = createCanonicalManager({
            packages: [],
            workingDir: wd,
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        expect((await m.resolveEntry(PROFILE, { version: "2.0.0" })).version).toBe("2.0.0");
        // 1.0.0 is a miss: example.fetched is there in 2.0.0, and it stays.
        await expect(m.resolveEntry(PROFILE, { version: "1.0.0" })).rejects.toThrow();
        expect((await m.resolveEntry(PROFILE, { version: "2.0.0" })).version).toBe("2.0.0");
        expect((await m.searchEntries({ url: PROFILE })).map((e) => e.version)).toEqual(["2.0.0"]);
        expect(await filesIn(missingDir(wd))).toEqual(["example.fetched-2.0.0.tgz"]);
        expect(s.requests.filter((u) => u.endsWith(".tgz"))).toEqual(["https://cdn.test/f-2.0.0.tgz"]);
        expect(fetched(m)).toHaveLength(1);
    });

    test("an attempt that fails does not take away a file that was there before it", async () => {
        const served = twoVersions();
        const s = server(served);
        const wd = dir();
        await fs.mkdir(missingDir(wd), { recursive: true });
        // A file of an earlier run, with a package that does not hold the url asked for.
        const earlier = packageTgz("example.fetched", "2.0.0", "http://example.org/fhir/StructureDefinition/Other");
        await fs.writeFile(path.join(missingDir(wd), "example.fetched-2.0.0.tgz"), earlier);
        served.files["https://cdn.test/f-2.0.0.tgz"] = earlier;
        served.files["https://cdn.test/f-1.0.0.tgz"] = earlier;
        const m = createCanonicalManager({
            packages: [],
            workingDir: wd,
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        await expect(m.resolveEntry(PROFILE)).rejects.toThrow();
        expect(await filesIn(missingDir(wd))).toEqual(["example.fetched-2.0.0.tgz"]);
    });

    test("an archive of an earlier run with another package under the old name is not installed", async () => {
        const served = twoVersions();
        const s = server(served);
        const wd = dir();
        await fs.mkdir(missingDir(wd), { recursive: true });
        const foreign = packageTgz("example.other", "3.0.0", PROFILE);
        await fs.writeFile(path.join(missingDir(wd), "example.fetched-2.0.0.tgz"), foreign);
        const m = createCanonicalManager({
            packages: [],
            workingDir: wd,
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        const entry = await m.resolveEntry(PROFILE);
        expect(entry.package).toEqual({ name: "example.fetched", version: "2.0.0" });
        expect(await m.searchEntries({ url: PROFILE })).toHaveLength(1);
        expect(
            Buffer.from(await fs.readFile(path.join(missingDir(wd), "example.fetched-2.0.0.tgz"))).equals(
                Buffer.from(foreign),
            ),
        ).toBe(true);
    });

    test("a file under the very name of the checked bytes but with other bytes is neither read nor overwritten", async () => {
        const served = twoVersions();
        const right = served.files["https://cdn.test/f-2.0.0.tgz"] as Uint8Array;
        const s = server(served);
        const wd = dir();
        await fs.mkdir(missingDir(wd), { recursive: true });
        const foreign = packageTgz("example.other", "3.0.0", PROFILE);
        const taken = path.join(missingDir(wd), `example.fetched-2.0.0-${digestOf(right)}.tgz`);
        await fs.writeFile(taken, foreign);
        const m = createCanonicalManager({
            packages: [],
            workingDir: wd,
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        expect((await m.resolveEntry(PROFILE)).package).toEqual({ name: "example.fetched", version: "2.0.0" });
        expect(Buffer.from(await fs.readFile(taken)).equals(Buffer.from(foreign))).toBe(true);
        const next = path.join(missingDir(wd), `example.fetched-2.0.0-${digestOf(right)}-1.tgz`);
        expect(Buffer.from(await fs.readFile(next)).equals(Buffer.from(right))).toBe(true);
    });

    test("the same bytes from an earlier run are used again, not written twice", async () => {
        const served = twoVersions();
        const right = served.files["https://cdn.test/f-2.0.0.tgz"] as Uint8Array;
        const s = server(served);
        const wd = dir();
        await fs.mkdir(missingDir(wd), { recursive: true });
        await fs.writeFile(path.join(missingDir(wd), `example.fetched-2.0.0-${digestOf(right)}.tgz`), right);
        const m = createCanonicalManager({
            packages: [],
            workingDir: wd,
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        expect((await m.resolveEntry(PROFILE)).version).toBe("2.0.0");
        expect(await fs.readdir(missingDir(wd))).toEqual([`example.fetched-2.0.0-${digestOf(right)}.tgz`]);
    });

    test("a pre-release is older than its release", async () => {
        const served = twoVersions();
        served.catalog[PROFILE] = [
            {
                name: "example.fetched",
                version: "1.0.0-beta",
                fhirVersion: "4.0.1",
                url: "https://cdn.test/f-beta.tgz",
            },
            { name: "example.fetched", version: "1.0.0", fhirVersion: "4.0.1", url: "https://cdn.test/f-1.0.0.tgz" },
        ];
        served.files["https://cdn.test/f-beta.tgz"] = packageTgz("example.fetched", "1.0.0-beta", PROFILE);
        const s = server(served);
        const m = createCanonicalManager({
            packages: [],
            workingDir: dir(),
            resolveMissing: { catalog: CATALOG, fhirVersion: "4.0.1", fetch: s.fetch },
        });
        await m.init();
        expect((await m.resolveEntry(PROFILE)).package?.version).toBe("1.0.0");
        expect(s.requests).not.toContain("https://cdn.test/f-beta.tgz");
    });
});
