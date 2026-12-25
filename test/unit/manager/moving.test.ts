import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { createCanonicalManager } from "../../../src";
import { basicCredentials, registryWithSlash, saidWithoutCredentials } from "../../../src/cache";
import { initCommand } from "../../../src/cli/init";
import { installPackages } from "../../../src/package";
import type { Config } from "../../../src/types";
import { catchConsole, changeWorkDir, tarOf } from "../../utils";

// A package named by something that moves — an address, a tag of the registry — is asked once
// (FHIR-114): what it was then is in the cache key and is what is installed. The registry and
// the addresses are a server started here; nothing leaves the machine.

const URL_OF = (name: string) => `http://example.org/fhir/StructureDefinition/${name}`;

const packageTgz = (name: string, version: string, dependencies?: Record<string, string>): Uint8Array =>
    gzipSync(
        tarOf({
            "package/package.json": JSON.stringify({ name, version, ...(dependencies ? { dependencies } : {}) }),
            "package/.index.json": JSON.stringify({
                "index-version": 1,
                files: [
                    { filename: "SD.json", resourceType: "StructureDefinition", id: "sd", url: URL_OF(name), version },
                ],
            }),
            "package/SD.json": JSON.stringify({
                resourceType: "StructureDefinition",
                id: "sd",
                url: URL_OF(name),
                version,
            }),
        }),
    );

type Asked = { path: string; authorization: string | null };

describe("a package named by an address or by a tag", () => {
    const tmpRoot = path.join(process.cwd(), "tmp", "moving-tests");
    let n = 0;
    const dir = () => path.join(tmpRoot, `wd-${++n}`);

    // What the server has: the versions of each package and where its tags point, and the
    // files served by address.
    const packages: Record<string, { tags: Record<string, string>; versions: string[] }> = {};
    // A second registry (`/elsewhere/`): the same names, its own tags.
    const elsewhere: Record<string, { tags: Record<string, string>; versions: string[] }> = {};
    const files: Record<string, Uint8Array | undefined> = {};
    let asked: Asked[] = [];
    let down = false;
    let notJson = false;
    let server: ReturnType<typeof Bun.serve>;
    let base = "";
    let registry = "";

    beforeAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(tmpRoot, { recursive: true });
        server = Bun.serve({
            port: 0,
            fetch: (request) => {
                const url = new URL(request.url);
                asked.push({ path: url.pathname + url.search, authorization: request.headers.get("authorization") });
                if (down) return new Response("down", { status: 503 });
                const tarball = url.pathname.match(/^\/tarballs\/(.+)-([^-]+)\.tgz$/);
                if (tarball) return new Response(packageTgz(tarball[1] as string, tarball[2] as string));
                const registryOf = url.pathname.match(/^\/(pkgs|elsewhere)\/(.+)$/);
                if (registryOf && notJson) return new Response("<html>not json</html>");
                if (registryOf) {
                    const name = decodeURIComponent(registryOf[2] as string);
                    const pkg = (registryOf[1] === "pkgs" ? packages : elsewhere)[name];
                    if (!pkg) return new Response("no such package", { status: 404 });
                    return Response.json({
                        name,
                        "dist-tags": pkg.tags,
                        versions: Object.fromEntries(
                            pkg.versions.map((version) => [
                                version,
                                { name, version, dist: { tarball: `${base}/tarballs/${name}-${version}.tgz` } },
                            ]),
                        ),
                    });
                }
                const bytes = files[url.pathname];
                return bytes ? new Response(bytes) : new Response("nothing here", { status: 404 });
            },
        });
        base = `http://localhost:${server.port}`;
        registry = `${base}/pkgs/`;
    });
    afterAll(async () => {
        server.stop(true);
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    });

    const manager = (workingDir: string, packagesOf: string[], config: Partial<Config> = {}) =>
        createCanonicalManager({ packages: packagesOf, workingDir, registry, ...config });
    const versionOf = async (m: ReturnType<typeof manager>, name: string): Promise<string | undefined> =>
        (await m.resolveEntry(URL_OF(name))).version;
    const records = (workingDir: string): string[] =>
        readdirSync(workingDir).filter((name) => /^[a-f0-9]{64}$/.test(name));
    // The answers written down: a file an answer.
    const noted = (workingDir: string): string[] =>
        existsSync(path.join(workingDir, "moving"))
            ? readdirSync(path.join(workingDir, "moving")).map((name) => path.join(workingDir, "moving", name))
            : [];
    const askedFor = (pathname: string): Asked[] => asked.filter((request) => request.path.startsWith(pathname));
    const failure = async (work: () => Promise<unknown>): Promise<{ code?: string; message: string }> =>
        work().then(
            () => {
                throw new Error("did not fail");
            },
            (error) => error,
        );

    describe("an address", () => {
        test("is asked once: what it served is kept as an archive and installed from the copy", async () => {
            files["/files/once.tgz"] = packageTgz("addr.once", "1.0.0");
            const address = `${base}/files/once.tgz`;
            const workingDir = dir();
            asked = [];
            const m = manager(workingDir, [address]);

            expect(await m.init()).toEqual({ [address]: { name: "addr.once", version: "1.0.0" } });
            expect(await versionOf(m, "addr.once")).toBe("1.0.0");

            // The installer is given the copy, not the address.
            expect(askedFor("/files/once.tgz")).toHaveLength(1);
            expect(readdirSync(path.join(workingDir, "archives"))).toHaveLength(1);
            await m.destroy();
        });

        test("a later manager over the same directory asks nobody and answers the same, whatever the address serves now", async () => {
            files["/files/warm.tgz"] = packageTgz("addr.warm", "1.0.0");
            const address = `${base}/files/warm.tgz`;
            const workingDir = dir();
            await (await initialized(manager(workingDir, [address]))).destroy();
            const before = records(workingDir);

            files["/files/warm.tgz"] = packageTgz("addr.warm", "2.0.0");
            asked = [];
            const later = await initialized(manager(workingDir, [address]));

            expect(asked).toEqual([]);
            expect(await versionOf(later, "addr.warm")).toBe("1.0.0");
            expect(records(workingDir)).toEqual(before);
            await later.destroy();
        });

        test("added again it is asked again: other bytes are another list, built beside the one in place", async () => {
            files["/files/again.tgz"] = packageTgz("addr.again", "1.0.0");
            const address = `${base}/files/again.tgz`;
            const workingDir = dir();
            const m = await initialized(manager(workingDir, [address]));
            const revision = m.revision();

            // The same bytes: nothing is built.
            await m.addPackages(address);
            expect(m.revision()).toBe(revision);
            expect(records(workingDir)).toHaveLength(1);

            files["/files/again.tgz"] = packageTgz("addr.again", "2.0.0");
            expect(await m.addPackages(address)).toEqual({ [address]: { name: "addr.again", version: "2.0.0" } });
            expect(await versionOf(m, "addr.again")).toBe("2.0.0");
            expect(m.revision()).toBeGreaterThan(revision);
            expect(records(workingDir)).toHaveLength(2);
            await m.destroy();

            // What is written down is the last answer: a later manager starts from it.
            asked = [];
            const later = await initialized(manager(workingDir, [address]));
            expect(asked).toEqual([]);
            expect(await versionOf(later, "addr.again")).toBe("2.0.0");
            await later.destroy();
        });

        test("asked again and not answered, the manager is as it was", async () => {
            files["/files/gone.tgz"] = packageTgz("addr.gone", "1.0.0");
            const address = `${base}/files/gone.tgz`;
            const workingDir = dir();
            const m = await initialized(manager(workingDir, [address]));
            const revision = m.revision();

            files["/files/gone.tgz"] = undefined;
            const error = await failure(() => m.addPackages(address));
            expect(error).toMatchObject({ code: "INSTALL_FAILED" });
            expect(error.message).toContain("HTTP 404");
            files["/files/gone.tgz"] = gzipSync(new TextEncoder().encode("not a tar"));
            expect(await failure(() => m.addPackages(address))).toMatchObject({ code: "INSTALL_FAILED" });

            expect(m.revision()).toBe(revision);
            expect(await versionOf(m, "addr.gone")).toBe("1.0.0");
            expect(await m.packages()).toEqual([{ name: "addr.gone", version: "1.0.0" }]);
            await m.destroy();
        });

        test("who asks is sent as a header, and is written nowhere: not in a file, not in an error", async () => {
            files["/files/secret.tgz"] = packageTgz("addr.secret", "1.0.0");
            const address = `http://someone:s3cret-pass@localhost:${server.port}/files/secret.tgz?token=s3cret-query`;
            const workingDir = dir();
            asked = [];
            const m = await initialized(manager(workingDir, [address]));

            expect(askedFor("/files/secret.tgz")).toEqual([
                {
                    path: "/files/secret.tgz?token=s3cret-query",
                    authorization: `Basic ${Buffer.from("someone:s3cret-pass").toString("base64")}`,
                },
            ]);
            expect(await versionOf(m, "addr.secret")).toBe("1.0.0");

            files["/files/secret.tgz"] = undefined;
            const error = await failure(() => m.addPackages(address));
            expect(error.message).toContain(`${base}/files/secret.tgz`);
            expect(error.message).not.toContain("s3cret");
            files["/files/secret.tgz"] = gzipSync(new TextEncoder().encode("not a tar"));
            expect((await failure(() => m.addPackages(address))).message).not.toContain("s3cret");
            await m.destroy();

            const written = (await fs.readdir(workingDir, { recursive: true, withFileTypes: true }))
                .filter((entry) => entry.isFile() && /\.(json|md)$/.test(entry.name))
                .map((entry) => path.join(entry.parentPath, entry.name));
            expect(noted(workingDir)).toHaveLength(1);
            for (const file of written) expect(readFileSync(file, "utf8")).not.toContain("s3cret");
        });

        test("the dependencies of what it served are installed from the registry", async () => {
            packages["addr.dep"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0"] };
            files["/files/with-dep.tgz"] = packageTgz("addr.with.dep", "1.0.0", { "addr.dep": "1.0.0" });
            const m = await initialized(manager(dir(), [`${base}/files/with-dep.tgz`]));

            expect((await m.packages()).map((p) => p.name).toSorted()).toEqual(["addr.dep", "addr.with.dep"]);
            await m.destroy();
        });

        test("prune() keeps the copy the index stands on, and removes the one of an earlier answer", async () => {
            files["/files/pruned.tgz"] = packageTgz("addr.pruned", "1.0.0");
            const address = `${base}/files/pruned.tgz`;
            const workingDir = dir();
            const m = await initialized(manager(workingDir, [address]));
            files["/files/pruned.tgz"] = packageTgz("addr.pruned", "2.0.0");
            await m.addPackages(address);
            expect(readdirSync(path.join(workingDir, "archives"))).toHaveLength(2);

            const removed = await m.prune();

            expect(removed.filter((p) => p.includes(`${path.sep}archives${path.sep}`))).toHaveLength(1);
            expect(readdirSync(path.join(workingDir, "archives"))).toHaveLength(1);
            expect(await versionOf(m, "addr.pruned")).toBe("2.0.0");
            // The record that is left installs again from the copy that is left.
            await fs.rm(path.join(workingDir, records(workingDir)[0] as string, "node"), { recursive: true });
            await m.destroy();
            const later = await initialized(manager(workingDir, [address]));
            expect(await versionOf(later, "addr.pruned")).toBe("2.0.0");
            await later.destroy();
        });

        test("a copy that is gone: a later manager asks the address, a manager that had it says so", async () => {
            files["/files/copy.tgz"] = packageTgz("addr.copy", "1.0.0");
            const address = `${base}/files/copy.tgz`;
            const workingDir = dir();
            const m = await initialized(manager(workingDir, [address]));
            await fs.rm(path.join(workingDir, "archives"), { recursive: true });

            // The list of this manager names bytes that are nowhere: nothing is installed in their place.
            files["/files/other.tgz"] = packageTgz("addr.other", "1.0.0");
            const error = await failure(() => m.addPackages(`${base}/files/other.tgz`));
            expect(error).toMatchObject({ code: "INSTALL_FAILED" });
            expect(error.message).toContain("add the package again");
            await m.destroy();

            files["/files/copy.tgz"] = packageTgz("addr.copy", "2.0.0");
            asked = [];
            const later = await initialized(manager(workingDir, [address]));
            expect(askedFor("/files/copy.tgz")).toHaveLength(1);
            expect(await versionOf(later, "addr.copy")).toBe("2.0.0");
            await later.destroy();
        });

        test("a copy that is other bytes is not what the address served: a later manager asks the address", async () => {
            files["/files/changed.tgz"] = packageTgz("addr.changed", "1.0.0");
            const address = `${base}/files/changed.tgz`;
            const workingDir = dir();
            await (await initialized(manager(workingDir, [address]))).destroy();
            const [copy] = readdirSync(path.join(workingDir, "archives"));
            await fs.writeFile(path.join(workingDir, "archives", copy as string), packageTgz("addr.changed", "6.6.6"));

            files["/files/changed.tgz"] = packageTgz("addr.changed", "2.0.0");
            asked = [];
            const later = await initialized(manager(workingDir, [address]));
            expect(askedFor("/files/changed.tgz")).toHaveLength(1);
            expect(await versionOf(later, "addr.changed")).toBe("2.0.0");
            await later.destroy();
        });
    });

    describe("a tag of the registry", () => {
        test("a name without a version is the latest when it is asked: that version is installed and is in the key", async () => {
            packages["tag.pkg"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0", "2.0.0"] };
            const workingDir = dir();
            const m = await initialized(manager(workingDir, ["tag.pkg"]));
            expect(await versionOf(m, "tag.pkg")).toBe("1.0.0");
            await m.destroy();
            const one = records(workingDir);

            // The tag moved: a later manager over the directory asks nobody and answers the same.
            (packages["tag.pkg"] as { tags: Record<string, string> }).tags.latest = "2.0.0";
            asked = [];
            const later = await initialized(manager(workingDir, ["tag.pkg"]));
            expect(asked).toEqual([]);
            expect(await versionOf(later, "tag.pkg")).toBe("1.0.0");

            // Named again it is asked again: another version is another list.
            expect(await later.addPackages("tag.pkg")).toEqual({ "tag.pkg": { name: "tag.pkg", version: "2.0.0" } });
            expect(await versionOf(later, "tag.pkg")).toBe("2.0.0");
            expect(records(workingDir).length).toBe(one.length + 1);
            await later.destroy();

            // A directory that never asked asks now.
            const fresh = await initialized(manager(dir(), ["tag.pkg@latest"]));
            expect(await versionOf(fresh, "tag.pkg")).toBe("2.0.0");
            await fresh.destroy();
        });

        test("flushCache() forgets what was asked: the next init asks again", async () => {
            packages["tag.flushed"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0", "2.0.0"] };
            files["/files/flushed.tgz"] = packageTgz("addr.flushed", "1.0.0");
            const address = `${base}/files/flushed.tgz`;
            const workingDir = dir();
            const m = await initialized(manager(workingDir, ["tag.flushed", address]));
            expect(noted(workingDir)).toHaveLength(2);

            (packages["tag.flushed"] as { tags: Record<string, string> }).tags.latest = "2.0.0";
            files["/files/flushed.tgz"] = packageTgz("addr.flushed", "2.0.0");
            await m.flushCache();
            expect(noted(workingDir)).toEqual([]);
            await m.init();

            expect(await versionOf(m, "tag.flushed")).toBe("2.0.0");
            expect(await versionOf(m, "addr.flushed")).toBe("2.0.0");
            await m.destroy();
        });

        test("dropCache reads nothing that was written down", async () => {
            packages["tag.dropped"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0", "2.0.0"] };
            const workingDir = dir();
            await (await initialized(manager(workingDir, ["tag.dropped"]))).destroy();

            (packages["tag.dropped"] as { tags: Record<string, string> }).tags.latest = "2.0.0";
            const m = await initialized(manager(workingDir, ["tag.dropped"], { dropCache: true }));
            expect(await versionOf(m, "tag.dropped")).toBe("2.0.0");
            await m.destroy();
        });

        test("the same name under another registry is another tag", async () => {
            packages["tag.where"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0", "2.0.0"] };
            elsewhere["tag.where"] = { tags: { latest: "2.0.0" }, versions: ["1.0.0", "2.0.0"] };
            const workingDir = dir();
            await (await initialized(manager(workingDir, ["tag.where"]))).destroy();

            // What the first registry said is not taken for the second.
            const other = await initialized(manager(workingDir, ["tag.where"], { registry: `${base}/elsewhere/` }));
            expect(await versionOf(other, "tag.where")).toBe("2.0.0");
            await other.destroy();

            // Nothing answers there, and nothing written down stands in for it.
            const nowhere = manager(workingDir, ["tag.where"], { registry: `${base}/nowhere/` });
            expect(await failure(() => nowhere.init())).toMatchObject({ code: "INSTALL_FAILED" });
        });

        test("who asks the registry is sent as a header and is not written down", async () => {
            packages["tag.secret"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0"] };
            const workingDir = dir();
            asked = [];
            const m = await initialized(
                manager(workingDir, ["tag.secret"], {
                    registry: `http://someone:s3cret-pass@localhost:${server.port}/pkgs/`,
                }),
            );
            expect(await versionOf(m, "tag.secret")).toBe("1.0.0");
            await m.destroy();

            expect(askedFor("/pkgs/tag.secret")[0]?.authorization).toBe(
                `Basic ${Buffer.from("someone:s3cret-pass").toString("base64")}`,
            );
            expect(noted(workingDir)).toHaveLength(1);
            for (const file of noted(workingDir)) expect(readFileSync(file, "utf8")).not.toContain("s3cret");
        });

        test("a scoped name is one segment of the address the registry is asked", async () => {
            packages["@scope/tag.scoped"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0"] };
            asked = [];
            const m = await initialized(manager(dir(), ["@scope/tag.scoped"]));
            // The first to ask is the manager, before the installer does.
            expect(asked[0]?.path).toBe("/pkgs/@scope%2ftag.scoped");
            expect(await versionOf(m, "@scope/tag.scoped")).toBe("1.0.0");
            await m.destroy();
        });

        test("a tag is one, however it is written: name and name@latest are the same version, in this manager and the next", async () => {
            packages["tag.twice"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0", "2.0.0"] };
            const workingDir = dir();
            const m = await initialized(manager(workingDir, ["tag.twice"]));
            expect(await versionOf(m, "tag.twice")).toBe("1.0.0");

            (packages["tag.twice"] as { tags: Record<string, string> }).tags.latest = "2.0.0";
            expect(await m.addPackages("tag.twice@latest")).toEqual({
                "tag.twice": { name: "tag.twice", version: "2.0.0" },
                "tag.twice@latest": { name: "tag.twice", version: "2.0.0" },
            });
            expect(await versionOf(m, "tag.twice")).toBe("2.0.0");
            // Whichever of the two is named again, and wherever it stands in the list.
            (packages["tag.twice"] as { tags: Record<string, string> }).tags.latest = "1.0.0";
            await m.addPackages("tag.twice");
            expect(await versionOf(m, "tag.twice")).toBe("1.0.0");
            (packages["tag.twice"] as { tags: Record<string, string> }).tags.latest = "2.0.0";
            await m.addPackages("tag.twice@latest");
            expect(await versionOf(m, "tag.twice")).toBe("2.0.0");
            await m.destroy();
            expect(noted(workingDir)).toHaveLength(1);

            // The tag moves on: what was written down answers, under either name (a new list
            // is a new record, so the installer does ask the registry — for 2.0.0).
            (packages["tag.twice"] as { tags: Record<string, string> }).tags.latest = "1.0.0";
            for (const list of [["tag.twice", "tag.twice@latest"], ["tag.twice"], ["tag.twice@latest"]]) {
                const later = await initialized(manager(workingDir, list));
                expect(await versionOf(later, "tag.twice")).toBe("2.0.0");
                await later.destroy();
            }
        });

        test("name@v1.0.0 is a version, as the installer takes it: no tag is asked", async () => {
            packages["tag.vee"] = { tags: { latest: "2.0.0" }, versions: ["1.0.0", "2.0.0"] };
            for (const packageManager of ["bun", "npm"] as const) {
                const workingDir = dir();
                const m = await initialized(manager(workingDir, ["tag.vee@v1.0.0"], { packageManager }));
                expect(await versionOf(m, "tag.vee")).toBe("1.0.0");
                expect(noted(workingDir)).toEqual([]);
                await m.destroy();
            }
        });

        test("a version is not asked: nothing is written down for it", async () => {
            packages["tag.pinned"] = { tags: { latest: "2.0.0" }, versions: ["1.0.0", "2.0.0"] };
            const workingDir = dir();
            const m = await initialized(manager(workingDir, ["tag.pinned@1.0.0"]));
            expect(await versionOf(m, "tag.pinned")).toBe("1.0.0");
            expect(noted(workingDir)).toEqual([]);
            await m.destroy();
        });

        test("another tag is asked the same way", async () => {
            packages["tag.named"] = { tags: { latest: "1.0.0", next: "2.0.0" }, versions: ["1.0.0", "2.0.0"] };
            const next = await initialized(manager(dir(), ["tag.named@next"]));
            expect(await versionOf(next, "tag.named")).toBe("2.0.0");
            await next.destroy();
        });

        test("a tag the registry does not have, a registry that does not answer: an error that names what was asked, without who asks", async () => {
            packages["tag.missing"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0"] };
            const none = await failure(() => manager(dir(), ["tag.missing@beta"]).init());
            expect(none).toMatchObject({ code: "INSTALL_FAILED" });
            expect(none.message).toContain('"beta"');

            const who = `http://someone:s3cret-pass@localhost:${server.port}/pkgs/?token=s3cret-query`;
            asked = [];
            down = true;
            try {
                const error = await failure(() => manager(dir(), ["tag.missing"], { registry: who }).init());
                expect(error).toMatchObject({ code: "INSTALL_FAILED" });
                expect(error.message).toContain("HTTP 503");
                expect(error.message).toContain(`${base}/pkgs/tag.missing`);
                expect(error.message).not.toContain("s3cret");
                expect(asked[0]?.authorization).toBe(`Basic ${Buffer.from("someone:s3cret-pass").toString("base64")}`);
            } finally {
                down = false;
            }
        });

        test("asked again and not answered, the manager is as it was", async () => {
            packages["tag.kept"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0"] };
            const m = await initialized(manager(dir(), ["tag.kept"]));
            const revision = m.revision();
            down = true;
            try {
                expect(await failure(() => m.addPackages("tag.kept"))).toMatchObject({ code: "INSTALL_FAILED" });
            } finally {
                down = false;
            }
            expect(m.revision()).toBe(revision);
            expect(await versionOf(m, "tag.kept")).toBe("1.0.0");
            await m.destroy();
        });
    });

    describe("the dependencies of a local package", () => {
        let folder = "";
        beforeAll(async () => {
            folder = path.join(tmpRoot, "local.own");
            await fs.mkdir(folder, { recursive: true });
            await fs.writeFile(
                path.join(folder, "package.json"),
                JSON.stringify({ name: "local.own", version: "1.0.0" }),
            );
            await fs.writeFile(
                path.join(folder, "SD.json"),
                JSON.stringify({ resourceType: "StructureDefinition", id: "own", url: URL_OF("local.own") }),
            );
        });

        test("an address and a tag among them are asked once, and again when the package is added again", async () => {
            packages["local.dep"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0", "2.0.0"] };
            files["/files/local-dep.tgz"] = packageTgz("local.addr", "1.0.0");
            const address = `${base}/files/local-dep.tgz`;
            const local = { name: "local.own", version: "1.0.0", path: folder, dependencies: ["local.dep", address] };
            const workingDir = dir();
            const m = await initialized(manager(workingDir, []));
            asked = [];
            await m.addLocalPackage(local);

            expect(askedFor("/files/local-dep.tgz")).toHaveLength(1);
            expect(await versionOf(m, "local.dep")).toBe("1.0.0");
            expect(await versionOf(m, "local.addr")).toBe("1.0.0");

            (packages["local.dep"] as { tags: Record<string, string> }).tags.latest = "2.0.0";
            files["/files/local-dep.tgz"] = packageTgz("local.addr", "2.0.0");
            await m.addLocalPackage(local);

            expect(await versionOf(m, "local.dep")).toBe("2.0.0");
            expect(await versionOf(m, "local.addr")).toBe("2.0.0");
            await m.destroy();
        });

        test("dependencies that are not installed are not asked", async () => {
            const address = `${base}/files/never.tgz`;
            const m = await initialized(manager(dir(), [], { skipLocalDependencyInstall: true }));
            asked = [];
            await m.addLocalPackage({
                name: "local.own",
                version: "1.0.0",
                path: folder,
                dependencies: ["no.such.package", address],
            });
            expect(asked).toEqual([]);
            await m.destroy();
        });
    });

    test("what is not named any more is not in the key: the same list is the same record", async () => {
        packages["tag.unnamed"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0"] };
        files["/files/unnamed.tgz"] = packageTgz("addr.unnamed", "1.0.0");
        const folder = path.join(tmpRoot, "local.unnamed");
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(
            path.join(folder, "package.json"),
            JSON.stringify({ name: "local.unnamed", version: "1.0.0" }),
        );
        await fs.writeFile(
            path.join(folder, "SD.json"),
            JSON.stringify({ resourceType: "StructureDefinition", id: "u", url: URL_OF("local.unnamed") }),
        );
        const local = { name: "local.unnamed", version: "1.0.0", path: folder };
        const workingDir = dir();
        const plain = await initialized(manager(workingDir, []));
        await plain.addLocalPackage(local);
        await plain.destroy();
        const before = records(workingDir).toSorted();

        const m = await initialized(manager(workingDir, []));
        await m.addLocalPackage({ ...local, dependencies: ["tag.unnamed"] });
        await m.addLocalPackage({ ...local, dependencies: [`${base}/files/unnamed.tgz`] });
        const withDependency = records(workingDir).length;
        expect(withDependency).toBe(before.length + 2);
        await m.addLocalPackage(local);

        expect(records(workingDir).length).toBe(withDependency);
        expect((await m.packages()).map((p) => p.name)).toEqual(["local.unnamed"]);
        await m.destroy();
    });

    test("a manager writes down what it asked, not what it has had: the answer of another manager stays", async () => {
        packages["tag.shared"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0", "2.0.0"] };
        files["/files/shared.tgz"] = packageTgz("addr.shared", "1.0.0");
        const workingDir = dir();
        const old = await initialized(manager(workingDir, ["tag.shared"]));

        (packages["tag.shared"] as { tags: Record<string, string> }).tags.latest = "2.0.0";
        const other = await initialized(manager(workingDir, []));
        await other.addPackages("tag.shared");
        await other.destroy();

        // It still answers 1.0.0, and a change of its own does not write that over 2.0.0.
        await old.addPackages(`${base}/files/shared.tgz`);
        expect(await versionOf(old, "tag.shared")).toBe("1.0.0");
        await old.destroy();

        asked = [];
        const later = await initialized(manager(workingDir, ["tag.shared"]));
        expect(asked).toEqual([]);
        expect(await versionOf(later, "tag.shared")).toBe("2.0.0");
        await later.destroy();
    });

    test("fcm init: a package named in the command is asked again, the list of the file is not", async () => {
        packages["cli.tag"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0", "2.0.0"] };
        const installed = async (args: string[]): Promise<string[]> =>
            (await catchConsole(() => initCommand(args))).filter((line) => line.includes("cli.tag@"));
        await changeWorkDir(dir(), async () => {
            expect(await installed(["cli.tag", "--registry", registry])).toEqual(["  cli.tag@1.0.0"]);

            (packages["cli.tag"] as { tags: Record<string, string> }).tags.latest = "2.0.0";
            asked = [];
            expect(await installed([])).toEqual(["  cli.tag@1.0.0"]);
            expect(asked).toEqual([]);

            expect(await installed(["cli.tag"])).toEqual(["  cli.tag@2.0.0"]);
            expect(await installed([])).toEqual(["  cli.tag@2.0.0"]);
        });
    });

    test("an answer written down that is not what the manager writes is an error, and flushCache() removes it", async () => {
        packages["tag.broken"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0"] };
        files["/files/broken.tgz"] = packageTgz("addr.broken", "1.0.0");
        const address = `${base}/files/broken.tgz`;
        for (const [spec, name, broken] of [
            ["tag.broken", "tag.broken", { version: "../../etc" }],
            [address, "addr.broken", { archive: "../../etc" }],
        ] as const) {
            const workingDir = dir();
            await (await initialized(manager(workingDir, [spec]))).destroy();
            const [file] = noted(workingDir);
            for (const content of ["not json", "null", "[]", "{}", JSON.stringify(broken)]) {
                await fs.writeFile(file as string, content);
                const m = manager(workingDir, [spec]);
                expect(await failure(() => m.init())).toMatchObject({ code: "CACHE_FAILED" });
            }
            const m = manager(workingDir, [spec]);
            await m.flushCache();
            await m.init();
            expect(await versionOf(m, name)).toBe("1.0.0");
            await m.destroy();
        }
    });

    describe("who asks is named nowhere", () => {
        const secretIn = (error: unknown): boolean => Bun.inspect(error).includes("s3cret");

        test("a reference that is not one and holds an address: the error names it without user, password and query", async () => {
            for (const spec of [
                ` https://someone:s3cret@localhost:${server.port}/files/x.tgz?token=s3cret`,
                `ftp://someone:s3cret@localhost:${server.port}/files/x.tgz?token=s3cret`,
                `ftp://someone:pass'with"s3cret@localhost:${server.port}/files/x.tgz`,
            ]) {
                const error = await failure(() => manager(dir(), [spec]).init());
                expect(error).toMatchObject({ code: "INVALID_PACKAGE_REF" });
                expect(error.message).toContain(`://localhost:${server.port}/files/x.tgz`);
                expect(secretIn(error)).toBe(false);
            }
            // A text that is not one address whole is not shown at all: a password with a
            // space in it would be cut in two, and the second half shown.
            for (const spec of [
                ` http://someone:pa s3cret@localhost:${server.port}/files/x.tgz`,
                " https://someone:s3cret@[nowhere/x.tgz",
                "someone:s3cret@nowhere and more",
                "someone:s3cret@nowhere",
            ]) {
                const error = await failure(() => manager(dir(), [spec]).init());
                expect(error).toMatchObject({ code: "INVALID_PACKAGE_REF" });
                expect(error.message).toContain("(not shown: it may hold a user name and a password)");
                expect(secretIn(error)).toBe(false);
            }
            // A reference with nothing of the kind in it is shown as it was given.
            const plain = await failure(() => manager(dir(), ["not a package#1.0.0"]).init());
            expect(plain.message).toContain('"not a package#1.0.0"');
        });

        test("an address that does not answer: neither the error nor its cause holds the query, the user or the password", async () => {
            // A port nothing listens on: the error of the fetch holds the address it asked.
            const closed = Bun.serve({ port: 0, fetch: () => new Response("") });
            const port = closed.port;
            await closed.stop(true);
            packages["tag.closed"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0"] };
            for (const m of [
                manager(dir(), [`http://someone:s3cret@localhost:${port}/files/x.tgz?token=s3cret`]),
                manager(dir(), ["tag.closed"], {
                    registry: `http://someone:s3cret@localhost:${port}/pkgs/?token=s3cret`,
                }),
            ]) {
                const error = (await failure(() => m.init())) as { code?: string; message: string; cause?: unknown };
                expect(error).toMatchObject({ code: "INSTALL_FAILED" });
                expect(error.message).toContain(`http://localhost:${port}/`);
                // What the fetch said is still there to read.
                expect(error.cause).toBeInstanceOf(Error);
                expect((error.cause as Error).message).not.toBe("");
                expect((error.cause as Error).constructor).toBe(Error);
                expect(Object.keys(error.cause as object)).toEqual([]);
                expect(secretIn(error)).toBe(false);
            }
        });

        test("what a failure said is kept with every address in it written without who asks", async () => {
            // A fetch of Node says only "fetch failed"; another one may name what it asked.
            const said = saidWithoutCredentials(
                Object.assign(new Error("connect to http://someone:s3cret@r.test/a?token=s3cret refused"), {
                    path: "http://r.test/a?token=s3cret",
                }),
            );
            expect(said.message).toBe("connect to http://r.test/a refused");
            expect(Object.keys(said)).toEqual([]);
            expect(saidWithoutCredentials("http://r.test/a?token=s3cret").message).toBe("http://r.test/a");
        });

        test("who asks, as an address names it: a user name, a password, either alone — read out of percents", () => {
            const base64 = (text: string): string => Buffer.from(text).toString("base64");
            expect(basicCredentials(new URL("http://who:pa%20ss%401@r.test/"))).toBe(base64("who:pa ss@1"));
            expect(basicCredentials(new URL("http://who@r.test/"))).toBe(base64("who:"));
            expect(basicCredentials(new URL("http://:only@r.test/"))).toBe(base64(":only"));
            expect(basicCredentials(new URL("http://r.test/?token=x"))).toBeUndefined();
        });

        test("a dependency an installed package names by what is not a reference: the installer does not show it", async () => {
            const error = await failure(() =>
                installPackages(["dep@http://someone:pa s3cret@r.test/x.tgz"], dir(), "bun", registry),
            );
            expect(error).toMatchObject({ code: "INVALID_PACKAGE_REF" });
            expect(error.message).toContain("(not shown: it may hold a user name and a password)");
            expect(secretIn(error)).toBe(false);
        });

        test("an answer that cannot be read: the cause is what the failure said, not its error", async () => {
            packages["tag.nojson"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0"] };
            notJson = true;
            try {
                const error = (await failure(() =>
                    manager(dir(), ["tag.nojson"], { registry: `${registry}?token=s3cret` }).init(),
                )) as { code?: string; message: string; cause?: unknown };
                expect(error).toMatchObject({ code: "INSTALL_FAILED" });
                expect(error.message).toContain("Cannot read the answer of");
                expect((error.cause as Error).message).not.toBe("");
                expect((error.cause as Error).constructor).toBe(Error);
                expect(secretIn(error)).toBe(false);
            } finally {
                notJson = false;
            }
            // The body of an address that breaks off half way: the headers promise more
            // than the socket gives.
            const cut = Bun.listen({
                hostname: "localhost",
                port: 0,
                socket: {
                    data(socket) {
                        socket.write("HTTP/1.1 200 OK\r\nContent-Length: 4096\r\n\r\n0123456789abcdef");
                        socket.end();
                    },
                },
            });
            try {
                const error = (await failure(() =>
                    manager(dir(), [`http://localhost:${cut.port}/files/cut.tgz?token=s3cret`]).init(),
                )) as { code?: string; message: string; cause?: unknown };
                expect(error).toMatchObject({ code: "INSTALL_FAILED" });
                expect(error.message).toContain("Cannot read what");
                expect((error.cause as Error).constructor).toBe(Error);
                expect(secretIn(error)).toBe(false);
            } finally {
                cut.stop(true);
            }
        });

        test("a password with a % that encodes nothing is sent as it is written, not an error of its own", async () => {
            files["/files/percent.tgz"] = packageTgz("addr.percent", "1.0.0");
            asked = [];
            const m = await initialized(
                manager(dir(), [`http://some%20one:abc%X%41%42@localhost:${server.port}/files/percent.tgz`]),
            );
            expect(await versionOf(m, "addr.percent")).toBe("1.0.0");
            expect(askedFor("/files/percent.tgz").map((request) => request.authorization)).toEqual([
                `Basic ${Buffer.from("some one:abc%XAB").toString("base64")}`,
            ]);
            await m.destroy();
        });

        test("a registry with a query: the slash and the name go to the path, the query stays whole", async () => {
            packages["tag.query"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0"] };
            for (const given of [`${base}/pkgs?token=s3cret`, `${base}/pkgs/?token=s3cret`]) {
                asked = [];
                const m = await initialized(manager(dir(), ["tag.query"], { registry: given }));
                expect(await versionOf(m, "tag.query")).toBe("1.0.0");
                expect(askedFor("/pkgs/tag.query")[0]?.path).toBe("/pkgs/tag.query?token=s3cret");
                await m.destroy();
            }
            expect(registryWithSlash("http://r.test/pkgs#x")).toBe("http://r.test/pkgs/#x");
            expect(registryWithSlash("http://r.test/pkgs/#x")).toBe("http://r.test/pkgs/#x");
            expect(registryWithSlash("http://r.test")).toBe("http://r.test/");
            // fcm init writes the registry the same way.
            await changeWorkDir(dir(), async () => {
                await catchConsole(() => initCommand(["tag.query", "--registry", `${base}/pkgs?token=s3cret#x`]));
                const written = JSON.parse(await fs.readFile("package.json", "utf8"));
                expect(written.fcm.registry).toBe(`${base}/pkgs/?token=s3cret#x`);
            });
        });

        test("the scheme of an address is written in any case: HTTP:// is an address, asked as one", async () => {
            files["/files/upper.tgz"] = packageTgz("addr.upper", "1.0.0");
            const address = `HTTP://someone:s3cret@localhost:${server.port}/files/upper.tgz`;
            const m = await initialized(manager(dir(), [address]));
            expect(await versionOf(m, "addr.upper")).toBe("1.0.0");
            await m.destroy();
        });

        test("an address or a registry that is not a url: the error does not hold what was given", async () => {
            const address = await failure(() => manager(dir(), ["https://someone:s3cret@"]).init());
            expect(address).toMatchObject({ code: "INVALID_PACKAGE_REF" });
            expect(secretIn(address)).toBe(false);

            packages["tag.nourl"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0"] };
            // The second reads as a url of the scheme `someone:` — and is not a registry.
            for (const notOne of ["http://someone:s3cret@", "someone:s3cret@nowhere"]) {
                for (const list of [["tag.nourl"], ["tag.nourl@1.0.0"]]) {
                    const registryOf = await failure(async () => manager(dir(), list, { registry: notOne }).init());
                    expect(registryOf).toMatchObject({ code: "INVALID_CONFIG" });
                    expect(secretIn(registryOf)).toBe(false);
                }
            }
        });

        test("an install that fails: neither the error nor its cause holds the user and password of the registry", async () => {
            for (const packageManager of ["bun", "npm"] as const) {
                for (const password of ["s3cret-pass", "s3cret'pass", "pa'ss s3cret"]) {
                    const m = manager(dir(), ["missing.pkg@1.2.3"], {
                        registry: `http://someone:${password}@localhost:${server.port}/pkgs/?token=s3cret`,
                        packageManager,
                    });
                    const error = (await failure(() => m.init())) as {
                        code?: string;
                        message: string;
                        cause?: unknown;
                    };
                    expect(error).toMatchObject({ code: "INSTALL_FAILED" });
                    // What the package manager said is still there to read.
                    expect(String((error.cause as Error).message)).toContain("missing.pkg");
                    expect(secretIn(error)).toBe(false);
                    expect(secretIn(error.cause)).toBe(false);
                }
            }
        });

        test("fcm init says so when it writes an address with a user, a password or a query into package.json", async () => {
            packages["cli.who"] = { tags: { latest: "1.0.0" }, versions: ["1.0.0"] };
            files["/files/cli-who.tgz"] = packageTgz("addr.cliwho", "1.0.0");
            const warnings = async (args: string[]): Promise<string[]> =>
                (await catchConsole(() => initCommand(args))).filter((line) => line.startsWith("ERROR: Warning"));
            await changeWorkDir(dir(), async () => {
                expect(await warnings(["cli.who", "--registry", registry])).toEqual([]);
                expect(await warnings([`${base}/files/cli-who.tgz`])).toEqual([]);
            });
            await changeWorkDir(dir(), async () => {
                const said = await warnings([
                    "cli.who",
                    "--registry",
                    `http://someone:s3cret@localhost:${server.port}/pkgs/`,
                ]);
                expect(said).toHaveLength(1);
                expect(said[0]).toContain("(fcm.registry)");
                expect(said[0]).not.toContain("s3cret");
            });
            await changeWorkDir(dir(), async () => {
                const said = await warnings([`${base}/files/cli-who.tgz?token=s3cret`, "--registry", registry]);
                expect(said).toHaveLength(1);
                expect(said[0]).toContain("(fcm.packages)");
                expect(said[0]).not.toContain("s3cret");
            });
        });
    });

    test("managers over one directory at the same time: each answer is written down, none is lost", async () => {
        const addresses = [1, 2, 3, 4, 5, 6].map((i) => {
            files[`/files/many-${i}.tgz`] = packageTgz(`addr.many${i}`, "1.0.0");
            return `${base}/files/many-${i}.tgz`;
        });
        const workingDir = dir();
        await Promise.all(
            addresses.map(async (address) => (await initialized(manager(workingDir, [address]))).destroy()),
        );
        expect(noted(workingDir)).toHaveLength(6);

        for (const i of [1, 2, 3, 4, 5, 6]) files[`/files/many-${i}.tgz`] = packageTgz(`addr.many${i}`, "2.0.0");
        asked = [];
        for (const [i, address] of addresses.entries()) {
            const later = await initialized(manager(workingDir, [address]));
            expect(await versionOf(later, `addr.many${i + 1}`)).toBe("1.0.0");
            await later.destroy();
        }
        expect(asked).toEqual([]);
    });
});

async function initialized<T extends { init(): Promise<unknown> }>(m: T): Promise<T> {
    await m.init();
    return m;
}
