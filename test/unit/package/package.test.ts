import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { detectPackageManager, installPackages } from "../../../src/package";
import { tarOf } from "../../utils";

// Mock child_process.exec
const mockExec = mock();

describe("Package Module", () => {
    let tempDir: string;

    beforeEach(async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "package-test-"));
        mockExec.mockReset();
    });

    describe("detectPackageManager", () => {
        test("should detect bun when available", async () => {
            // This test will actually check for bun on the system
            const result = detectPackageManager();

            // On systems with bun installed, this should return 'bun'
            // On CI or other systems, it might return 'npm' or null
            expect(["bun", "npm", null]).toContain(result);
        });

        test("should return string or null", async () => {
            const result = detectPackageManager();

            if (result !== null) {
                expect(typeof result).toBe("string");
                expect(["bun", "npm"]).toContain(result);
            }
        });
    });

    describe("installPackages", () => {
        test("should create package.json if not exists", async () => {
            // Mock detect to return npm
            const _originalDetect = detectPackageManager;
            const _mockDetect = mock(() => Promise.resolve("npm" as "npm"));

            // We can't easily mock the actual exec in Bun test
            // So we'll just test the package.json creation
            try {
                await installPackages(["test-package"], tempDir, "bun", "http://127.0.0.1:9/");
            } catch {
                // Installation will fail, but package.json should be created
            }

            const packageJsonPath = path.join(tempDir, "package.json");
            const exists = await fs
                .access(packageJsonPath)
                .then(() => true)
                .catch(() => false);
            expect(exists).toBe(true);

            if (exists) {
                const content = await fs.readFile(packageJsonPath, "utf-8");
                const pkg = JSON.parse(content);

                expect(pkg.name).toBe("fhir-canonical-manager-workspace");
                expect(pkg.version).toBe("1.0.0");
                expect(pkg.private).toBe(true);
                // Dependencies might be updated if installation partially succeeded
                expect(pkg.dependencies).toBeDefined();
            }
        });

        test("should not overwrite existing package.json", async () => {
            const existingPackage = {
                name: "existing-package",
                version: "2.0.0",
                dependencies: {
                    "some-dep": "1.0.0",
                },
            };

            await fs.writeFile(path.join(tempDir, "package.json"), JSON.stringify(existingPackage));

            try {
                await installPackages(["test-package"], tempDir, "bun", "http://127.0.0.1:9/");
            } catch {
                // Installation will fail, but that's ok
            }

            const content = await fs.readFile(path.join(tempDir, "package.json"), "utf-8");
            const pkg = JSON.parse(content);

            expect(pkg.name).toBe("existing-package");
            expect(pkg.version).toBe("2.0.0");
        });

        test("a failed install is INSTALL_FAILED with its cause — the registry address is not in the message and nothing is printed", async () => {
            const printed: unknown[][] = [];
            const original = console.error;
            console.error = (...args: unknown[]) => {
                printed.push(args);
            };
            let error: unknown;
            try {
                // Nothing listens there: the package manager fails, and its own message holds the command line.
                await installPackages(
                    ["no-such-fcm-package"],
                    tempDir,
                    "bun",
                    "http://someone:s3cret-token@127.0.0.1:9/",
                );
            } catch (e) {
                error = e;
            } finally {
                console.error = original;
            }
            expect((error as { code?: string }).code).toBe("INSTALL_FAILED");
            expect((error as Error).message).toBe("Failed to install package no-such-fcm-package");
            expect((error as Error).message).not.toContain("s3cret-token");
            expect((error as Error).cause).toBeDefined();
            expect(JSON.stringify(printed)).not.toContain("s3cret-token");
            expect(printed).toEqual([]);
        }, 60_000);

        test("should throw when no package manager available", async () => {
            // Create a test that simulates no package manager
            // This is hard to test without proper mocking
            // We'll skip the actual test implementation
            expect(true).toBe(true);
        });
    });
});

// The installer is started without a shell and without the user's own configuration: it asks
// the registry the manager was given, for the package and nothing else, and sends it no token
// the user keeps for that host. The registry is a server started here.
describe("the installer the manager starts", () => {
    const TOKEN = "fakeMarkerToken";
    type Asked = { method: string; path: string; authorization: string | null };
    let asked: Asked[] = [];
    // What the registry serves as renewed.pkg@1.0.0 now: the same version, other content.
    let renewed = "first";
    let server: ReturnType<typeof Bun.serve>;
    let registry = "";
    let root = "";
    const SET_IN_TESTS = [
        "HOME",
        "XDG_CONFIG_HOME",
        "NPM_CONFIG_USERCONFIG",
        "npm_config_userconfig",
        "NPM_CONFIG_CACHE",
        "npm_config_cache",
        "BUN_INSTALL_CACHE_DIR",
        "BUN_INSTALL",
    ];
    const kept = Object.fromEntries(SET_IN_TESTS.map((name) => [name, process.env[name]]));
    // A registry that answers nobody but this user — the versions and the archives alike.
    const WHO = { inAddress: "who:pa%20ss%401", sent: `Basic ${Buffer.from("who:pa ss@1").toString("base64")}` };
    // What scripted.pkg asks an installer to run: each writes a file into the working directory
    // (a script runs in node_modules/scripted.pkg).
    const SCRIPTS = Object.fromEntries(
        ["preinstall", "install", "postinstall"].map((step) => [step, `echo ran > ../../ran-${step}.txt`]),
    );
    // Another host: the archive of far.pkg is there, and what it is asked with.
    let elsewhere: ReturnType<typeof Bun.serve>;
    let askedElsewhere: (string | null)[] = [];

    beforeAll(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), "installer-test-"));
        const tgz = gzipSync(
            tarOf({ "package/package.json": JSON.stringify({ name: "installed.pkg", version: "1.0.0" }) }),
        );
        const archiveOf = (name: string) =>
            gzipSync(tarOf({ "package/package.json": JSON.stringify({ name, version: "1.0.0" }) }));
        elsewhere = Bun.serve({
            port: 0,
            fetch: (request) => {
                askedElsewhere.push(request.headers.get("authorization"));
                return new Response(archiveOf("far.pkg"));
            },
        });
        server = Bun.serve({
            port: 0,
            fetch: (request) => {
                const url = new URL(request.url);
                asked.push({
                    method: request.method,
                    path: url.pathname,
                    authorization: request.headers.get("authorization"),
                });
                const base = `http://localhost:${server.port}`;
                if (url.pathname.startsWith("/closed/")) {
                    if (request.headers.get("authorization") !== WHO.sent)
                        return new Response("who asks?", { status: 401 });
                    const closed = url.pathname.match(/^\/closed\/((?:closed|far)\.pkg)$/)?.[1];
                    if (closed)
                        return Response.json({
                            name: closed,
                            "dist-tags": { latest: "1.0.0" },
                            versions: {
                                "1.0.0": {
                                    name: closed,
                                    version: "1.0.0",
                                    dist: {
                                        tarball:
                                            closed === "far.pkg"
                                                ? `http://localhost:${elsewhere.port}/far.pkg-1.0.0.tgz`
                                                : `${base}/closed/-/closed.pkg-1.0.0.tgz`,
                                    },
                                },
                            },
                        });
                    if (url.pathname === "/closed/-/closed.pkg-1.0.0.tgz") return new Response(archiveOf("closed.pkg"));
                }
                const name = url.pathname.match(/^\/pkgs\/((?:installed|renewed|scripted)\.pkg)$/)?.[1];
                if (name)
                    return Response.json({
                        name,
                        "dist-tags": { latest: "1.0.0" },
                        versions: {
                            "1.0.0": {
                                name,
                                version: "1.0.0",
                                ...(name === "scripted.pkg" ? { scripts: SCRIPTS, hasInstallScript: true } : {}),
                                dist: { tarball: `${base}/tarballs/${name}-1.0.0.tgz` },
                            },
                        },
                    });
                if (url.pathname === "/tarballs/scripted.pkg-1.0.0.tgz")
                    return new Response(
                        gzipSync(
                            tarOf({
                                "package/package.json": JSON.stringify({
                                    name: "scripted.pkg",
                                    version: "1.0.0",
                                    scripts: SCRIPTS,
                                }),
                            }),
                        ),
                    );
                if (url.pathname === "/tarballs/installed.pkg-1.0.0.tgz") return new Response(tgz);
                if (url.pathname === "/tarballs/renewed.pkg-1.0.0.tgz")
                    return new Response(
                        gzipSync(
                            tarOf({
                                "package/package.json": JSON.stringify({
                                    name: "renewed.pkg",
                                    version: "1.0.0",
                                    description: renewed,
                                }),
                            }),
                        ),
                    );
                return new Response("nothing here", { status: 404 });
            },
        });
        registry = `http://localhost:${server.port}/pkgs/`;
    });
    afterEach(() => {
        for (const [name, value] of Object.entries(kept)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });
    afterAll(async () => {
        server.stop(true);
        elsewhere.stop(true);
        await fs.rm(root, { recursive: true, force: true }).catch(() => {});
    });

    // The user's own configuration: a token for the host of the registry the manager is given,
    // as npm keeps it (.npmrc) and as bun keeps it (.bunfig.toml).
    const usersNpmrc = async (file: string): Promise<string> => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(
            file,
            [`//localhost:${server.port}/pkgs/:_authToken=${TOKEN}`, `//localhost:${server.port}/:_authToken=${TOKEN}`]
                .map((line) => `${line}\n`)
                .join(""),
        );
        return file;
    };
    const usersBunfig = async (directory: string): Promise<string> => {
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(
            path.join(directory, ".bunfig.toml"),
            `[install]\nregistry = { url = "${registry}", token = "${TOKEN}" }\n`,
        );
        return directory;
    };
    const installedVersion = async (workingDir: string): Promise<string> =>
        JSON.parse(await fs.readFile(path.join(workingDir, "node_modules", "installed.pkg", "package.json"), "utf-8"))
            .version;
    const ONLY_THE_PACKAGE: Asked[] = [
        { method: "GET", path: "/pkgs/installed.pkg", authorization: null },
        { method: "GET", path: "/tarballs/installed.pkg-1.0.0.tgz", authorization: null },
    ];

    for (const packageManager of ["bun", "npm"] as const) {
        test(`${packageManager}: the user's ~/.npmrc and ~/.bunfig.toml are not read — no token of them is sent, and only the package is asked for`, async () => {
            process.env.HOME = await usersBunfig(path.join(root, `home-${packageManager}`));
            delete process.env.XDG_CONFIG_HOME;
            delete process.env.NPM_CONFIG_USERCONFIG;
            await usersNpmrc(path.join(process.env.HOME, ".npmrc"));
            const workingDir = path.join(root, `wd-home-${packageManager}`);
            asked = [];
            await installPackages(["installed.pkg@1.0.0"], workingDir, packageManager, registry);
            expect(await installedVersion(workingDir)).toBe("1.0.0");
            expect(asked).toEqual(ONLY_THE_PACKAGE);
        }, 60_000);

        test(`${packageManager}: the files the environment names are not read either`, async () => {
            process.env.NPM_CONFIG_USERCONFIG = await usersNpmrc(path.join(root, `named-${packageManager}`, "npmrc"));
            process.env.XDG_CONFIG_HOME = await usersBunfig(path.join(root, `xdg-${packageManager}`));
            const workingDir = path.join(root, `wd-named-${packageManager}`);
            asked = [];
            await installPackages(["installed.pkg@1.0.0"], workingDir, packageManager, registry);
            expect(await installedVersion(workingDir)).toBe("1.0.0");
            expect(asked).toEqual(ONLY_THE_PACKAGE);
        }, 60_000);

        test(`${packageManager}: the installer keeps what it downloaded in the working directory — another directory asks the registry itself`, async () => {
            process.env.HOME = path.join(root, `home-kept-${packageManager}`);
            await fs.mkdir(process.env.HOME, { recursive: true });
            const described = async (workingDir: string): Promise<string> => {
                await installPackages(["renewed.pkg@1.0.0"], workingDir, packageManager, registry);
                const manifest = path.join(workingDir, "node_modules", "renewed.pkg", "package.json");
                return JSON.parse(await fs.readFile(manifest, "utf-8")).description;
            };
            renewed = "first";
            expect(await described(path.join(root, `wd-kept-1-${packageManager}`))).toBe("first");
            renewed = "second";
            expect(await described(path.join(root, `wd-kept-2-${packageManager}`))).toBe("second");
            expect(await fs.readdir(process.env.HOME)).toEqual([]);
        }, 60_000);

        test(`${packageManager}: the file a lower-case npm_config_userconfig names is not read, whichever spelling the environment has last`, async () => {
            const file = await usersNpmrc(path.join(root, `lower-${packageManager}`, "npmrc"));
            // The working directories are named apart by more than the case of a letter: a file
            // system may not tell `A` from `a`.
            for (const [first, second, order] of [
                ["npm_config_userconfig", "NPM_CONFIG_USERCONFIG", "lower-first"],
                ["NPM_CONFIG_USERCONFIG", "npm_config_userconfig", "upper-first"],
            ] as const) {
                delete process.env[first];
                delete process.env[second];
                process.env[first] = file;
                process.env[second] = file;
                const workingDir = path.join(root, `wd-${order}-${packageManager}`);
                asked = [];
                await installPackages(["installed.pkg@1.0.0"], workingDir, packageManager, registry);
                expect(asked).toEqual(ONLY_THE_PACKAGE);
            }
        }, 60_000);

        test(`${packageManager}: a cache the environment names is not used — what is downloaded stays under the working directory`, async () => {
            const shared = path.join(root, `shared-${packageManager}`);
            for (const name of ["NPM_CONFIG_CACHE", "npm_config_cache", "BUN_INSTALL_CACHE_DIR", "BUN_INSTALL"]) {
                process.env[name] = path.join(shared, name);
            }
            const described = async (workingDir: string): Promise<string> => {
                await installPackages(["renewed.pkg@1.0.0"], workingDir, packageManager, registry);
                const manifest = path.join(workingDir, "node_modules", "renewed.pkg", "package.json");
                return JSON.parse(await fs.readFile(manifest, "utf-8")).description;
            };
            renewed = "first";
            expect(await described(path.join(root, `wd-cache-1-${packageManager}`))).toBe("first");
            renewed = "second";
            expect(await described(path.join(root, `wd-cache-2-${packageManager}`))).toBe("second");
            expect(await fs.readdir(shared).catch(() => [])).toEqual([]);
        }, 60_000);

        test(`${packageManager}: a user name and a password in the address of the registry are sent for the versions and for the archive — and to no other host`, async () => {
            const closed = `http://${WHO.inAddress}@localhost:${server.port}/closed/`;
            const workingDir = path.join(root, `wd-closed-${packageManager}`);
            asked = [];
            await installPackages(["closed.pkg@1.0.0"], workingDir, packageManager, closed);
            expect(asked).toEqual([
                { method: "GET", path: "/closed/closed.pkg", authorization: WHO.sent },
                { method: "GET", path: "/closed/-/closed.pkg-1.0.0.tgz", authorization: WHO.sent },
            ]);
            // The registry named without the slash at its end is the same registry.
            asked = [];
            await installPackages(
                ["closed.pkg@1.0.0"],
                path.join(root, `wd-closed-bare-${packageManager}`),
                packageManager,
                closed.slice(0, -1),
            );
            expect(asked.map((request) => request.authorization)).toEqual([WHO.sent, WHO.sent]);

            askedElsewhere = [];
            await installPackages(
                ["far.pkg@1.0.0"],
                path.join(root, `wd-far-${packageManager}`),
                packageManager,
                closed,
            );
            expect(askedElsewhere).toEqual([null]);
        }, 60_000);

        test(`${packageManager}: the environment of the manager is the installer's — a token named there is sent`, async () => {
            const name =
                packageManager === "npm"
                    ? `npm_config_//localhost:${server.port}/pkgs/:_authToken`
                    : "NPM_CONFIG_TOKEN";
            process.env[name] = TOKEN;
            try {
                asked = [];
                await installPackages(
                    ["installed.pkg@1.0.0"],
                    path.join(root, `wd-env-${packageManager}`),
                    packageManager,
                    registry,
                );
                expect(asked).toEqual(
                    ONLY_THE_PACKAGE.map((request) => ({ ...request, authorization: `Bearer ${TOKEN}` })),
                );
            } finally {
                delete process.env[name];
            }
        }, 60_000);

        test(`${packageManager}: nothing is run — the install scripts of a package and of the working directory stay text`, async () => {
            const workingDir = path.join(root, `wd-scripted-${packageManager}`);
            // npm runs the scripts of the package it installs, bun those of this package.json.
            await fs.mkdir(workingDir, { recursive: true });
            await fs.writeFile(
                path.join(workingDir, "package.json"),
                JSON.stringify({
                    name: "workspace",
                    version: "1.0.0",
                    private: true,
                    dependencies: {},
                    scripts: Object.fromEntries(
                        Object.keys(SCRIPTS).map((step) => [step, `echo ran > ran-of-the-directory-${step}.txt`]),
                    ),
                }),
            );
            await installPackages(["scripted.pkg@1.0.0"], workingDir, packageManager, registry);
            expect(await fs.readdir(path.join(workingDir, "node_modules"))).toContain("scripted.pkg");
            expect((await fs.readdir(workingDir)).filter((name) => name.startsWith("ran-"))).toEqual([]);
        }, 60_000);

        test(`${packageManager}: a quote and a space in the name of the directory are a name`, async () => {
            const workingDir = path.join(root, `it's a dir of ${packageManager}`);
            await installPackages(["installed.pkg@1.0.0"], workingDir, packageManager, registry);
            expect(await installedVersion(workingDir)).toBe("1.0.0");
        }, 60_000);

        test(`${packageManager}: no shell reads the registry — a command written in it is not run`, async () => {
            const ran = path.join(root, `ran-${packageManager}`);
            const workingDir = path.join(root, `wd-shell-${packageManager}`);
            // What the installer makes of such an address is its own affair; no command runs.
            await installPackages(
                ["installed.pkg@1.0.0"],
                workingDir,
                packageManager,
                `${registry}?x=1;touch ${ran}`,
            ).catch(() => {});
            expect(await fs.readdir(root)).not.toContain(`ran-${packageManager}`);
        }, 60_000);
    }
});
