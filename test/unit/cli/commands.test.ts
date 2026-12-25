import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { isFcmError } from "../../../src";
import { initCommand } from "../../../src/cli/init";
import { listCommand } from "../../../src/cli/list";
import { pruneCommand } from "../../../src/cli/prune";
import { resolveCommand } from "../../../src/cli/resolve";
import { run } from "../../../src/cli/run";
import { searchParamCommand } from "../../../src/cli/searchparam";
import { getConfigFromPackageJson, loadPackageJson, readVersion } from "../../../src/cli/shared";
import { catchConsole, changeWorkDir, tarOf } from "../../utils";

// The commands of the CLI say what went wrong (FHIR-110, 49): nothing is made up, nothing
// that could not be read is written over, "not found" is said only when that is the error.
// No network: the packages are archives written here.

const root = path.join(process.cwd(), "tmp", "cli-command-tests");
let n = 0;
const dir = () => path.join(root, `wd-${++n}`);
const U = "http://example.org/fhir/StructureDefinition/CliProfile";
const FILE = "StructureDefinition-CliProfile.json";

const archive = (file: string, manifest = true, name = "cli.pkg"): void => {
    fs.writeFileSync(
        file,
        gzipSync(
            tarOf({
                ...(manifest ? { "package/package.json": JSON.stringify({ name, version: "1.0.0" }) } : {}),
                "package/.index.json": JSON.stringify({
                    "index-version": 1,
                    files: [
                        {
                            filename: FILE,
                            resourceType: "StructureDefinition",
                            id: "CliProfile",
                            url: U,
                            version: "1.0.0",
                        },
                    ],
                }),
                [`package/${FILE}`]: JSON.stringify({
                    resourceType: "StructureDefinition",
                    id: "CliProfile",
                    url: U,
                    version: "1.0.0",
                    title: "from the archive",
                }),
            }),
        ),
    );
};

// The error a command threw, with what it printed.
const failing = async (action: () => Promise<void>): Promise<{ error: unknown; said: string[] }> => {
    let error: unknown;
    const said = await catchConsole(async () => {
        try {
            await action();
        } catch (e) {
            error = e;
        }
    });
    return { error, said };
};

const filesNamed = (folder: string, name: string): string[] =>
    fs
        .readdirSync(folder, { recursive: true, encoding: "utf8" })
        .filter((file) => path.basename(file) === name)
        .map((file) => path.join(folder, file));

afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

describe("fcm --version", () => {
    test("the version is the one the package.json of fcm says", () => {
        const own = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf-8"));
        expect(readVersion()).toBe(own.version);
    });

    test("a package.json that cannot be read, or names no version, is an error — no version is made up", async () => {
        await changeWorkDir(dir(), async () => {
            expect(() => readVersion(path.resolve("absent.json"))).toThrow("Cannot read the version of fcm");
            fs.writeFileSync("broken.json", "{");
            expect(() => readVersion(path.resolve("broken.json"))).toThrow("Cannot read the version of fcm");
            fs.writeFileSync("nameless.json", JSON.stringify({ name: "x" }));
            expect(() => readVersion(path.resolve("nameless.json"))).toThrow("names no version");
        });
    });
});

describe("the package.json of the project", () => {
    test("none is null; one that is not JSON, not an object, or cannot be read is an error", async () => {
        await changeWorkDir(dir(), async () => {
            expect(await loadPackageJson()).toBeNull();

            fs.writeFileSync("package.json", '{ "name": "mine", ');
            await expect(loadPackageJson()).rejects.toThrow("is not JSON");

            fs.writeFileSync("package.json", "[1, 2]");
            await expect(loadPackageJson()).rejects.toThrow("is not a JSON object");

            fs.rmSync("package.json");
            fs.mkdirSync("package.json");
            await expect(loadPackageJson()).rejects.toThrow("Cannot read");
        });
    });
});

describe("the fcm section of the package.json", () => {
    const sections: [unknown, string][] = [
        ["keep-me", '"fcm" is not an object'],
        [["a"], '"fcm" is not an object'],
        [{ packages: "keep-me" }, '"fcm.packages" is not a list of strings'],
        [{ packages: ["a", 1] }, '"fcm.packages" is not a list of strings'],
        [{ packages: [], registry: 5 }, '"fcm.registry" is not a string'],
        [{ packages: [], registry: "" }, '"fcm.registry" is empty'],
        [{ packages: [], registry: "  " }, '"fcm.registry" is empty'],
        [{ packages: [], packageManager: "yarn" }, '"fcm.packageManager" is not one of bun, npm'],
    ];

    test("a field of another shape is an error that names it, for every command", async () => {
        await changeWorkDir(dir(), async () => {
            for (const [fcm, message] of sections) {
                fs.writeFileSync("package.json", JSON.stringify({ name: "mine", fcm }));
                await expect(loadPackageJson()).rejects.toThrow(message);
            }
            fs.writeFileSync("package.json", JSON.stringify({ name: "mine" }));
            expect(await loadPackageJson()).toEqual({ name: "mine" });
        });
    });

    test("fcm init does not write over a list it could not read", async () => {
        await changeWorkDir(dir(), async () => {
            const mine = JSON.stringify({ name: "mine", fcm: { packages: "keep-me" } });
            fs.writeFileSync("package.json", mine);
            archive("a.tgz");

            const { error } = await failing(() => initCommand(["./a.tgz"]));

            expect(String((error as Error)?.message)).toContain('"fcm.packages" is not a list of strings');
            expect(fs.readFileSync("package.json", "utf-8")).toBe(mine);
            expect(fs.existsSync(".fcm")).toBe(false);
        });
    }, 60_000);

    test("every command gives the manager the same configuration: the section, and the folder of the CLI", async () => {
        await changeWorkDir(dir(), async () => {
            const config = getConfigFromPackageJson({
                fcm: { packages: ["a"], registry: "https://r.test/", packageManager: "npm" },
            });
            expect(config).toEqual({
                packages: ["a"],
                registry: "https://r.test/",
                packageManager: "npm",
                workingDir: path.join(process.cwd(), ".fcm"),
            });
            // What the section does not say is not set: the manager has its own defaults.
            expect(getConfigFromPackageJson({})).toEqual({
                packages: [],
                workingDir: path.join(process.cwd(), ".fcm"),
            });
        });
    });
});

describe("fcm init", () => {
    test("a registry named and empty is an error, on the command line and in the file: nothing is installed or written", async () => {
        await changeWorkDir(dir(), async () => {
            archive("a.tgz");
            for (const args of [
                ["./a.tgz", "--registry"],
                ["./a.tgz", "--registry", ""],
                ["./a.tgz", "--registry", "  "],
            ]) {
                const { error } = await failing(() => initCommand(args));
                expect(String((error as Error)?.message)).toContain("--registry needs an address");
            }
            expect(fs.readdirSync(".").toSorted()).toEqual(["a.tgz"]);

            const before = JSON.stringify({ name: "mine", fcm: { packages: ["./a.tgz"], registry: "" } });
            fs.writeFileSync("package.json", before);
            const { error } = await failing(() => initCommand([]));
            expect(String((error as Error)?.message)).toContain('"fcm.registry" is empty');
            expect(fs.readFileSync("package.json", "utf8")).toBe(before);
            expect(fs.readdirSync(".").toSorted()).toEqual(["a.tgz", "package.json"]);
        });
    }, 60_000);

    test("the manager works in the folder of the CLI: the README.md of the project is not written", async () => {
        await changeWorkDir(dir(), async () => {
            archive("a.tgz");
            await catchConsole(() => initCommand(["./a.tgz"]));

            expect(fs.existsSync("README.md")).toBe(false);
            expect(fs.readdirSync(".").toSorted()).toEqual([".fcm", "a.tgz", "package.json"]);
            expect(fs.existsSync(path.join(".fcm", "archives"))).toBe(true);
        });

        await changeWorkDir(dir(), async () => {
            archive("a.tgz");
            fs.writeFileSync("README.md", "# My project\n");
            await catchConsole(() => initCommand(["./a.tgz"]));
            await catchConsole(() => listCommand([]));

            expect(fs.readFileSync("README.md", "utf-8")).toBe("# My project\n");
        });
    }, 60_000);

    test("the commands after init find what init built: one cache, with the package manager of the section", async () => {
        await changeWorkDir(dir(), async () => {
            archive("a.tgz");
            fs.writeFileSync("package.json", JSON.stringify({ name: "mine", fcm: { packageManager: "npm" } }));
            await catchConsole(() => initCommand(["./a.tgz"]));
            const caches = () => fs.readdirSync(".fcm").filter((name) => /^[a-f0-9]{64}$/.test(name));
            const built = caches();
            expect(built).toHaveLength(1);

            await catchConsole(() => searchParamCommand(["Patient"]));
            await catchConsole(() => listCommand([]));
            await catchConsole(() => resolveCommand([U, "--fields", "title"]));

            expect(caches()).toEqual(built);
        });
    }, 120_000);

    test("a package.json that is not JSON is an error and is left as it is", async () => {
        await changeWorkDir(dir(), async () => {
            const broken = '{ "name": "mine", "scripts": { "build": "tsc" }, ';
            fs.writeFileSync("package.json", broken);
            archive("a.tgz");

            const { error } = await failing(() => initCommand(["./a.tgz"]));

            expect(String((error as Error)?.message)).toContain("is not JSON");
            expect(fs.readFileSync("package.json", "utf-8")).toBe(broken);
        });
    }, 60_000);

    test("the manager installs the packages: the list is written, nothing is put into node_modules of the project", async () => {
        await changeWorkDir(dir(), async () => {
            archive("a.tgz");

            const said = await catchConsole(() => initCommand(["./a.tgz"]));

            const written = JSON.parse(fs.readFileSync("package.json", "utf-8"));
            expect(written.fcm.packages).toEqual(["./a.tgz"]);
            expect(typeof written.fcm.registry).toBe("string");
            expect(written.dependencies).toBeUndefined();
            expect(fs.existsSync("node_modules")).toBe(false);
            expect(said).toContain("Created package.json");
            expect(said).toContain("  cli.pkg@1.0.0");
        });
    }, 60_000);

    test("the list of the file stays first and in its order; the fields of the file are kept", async () => {
        await changeWorkDir(dir(), async () => {
            archive("a.tgz");
            fs.writeFileSync(
                "package.json",
                JSON.stringify({
                    name: "mine",
                    scripts: { build: "tsc" },
                    fcm: { packages: ["./a.tgz"], registry: "https://r.test/" },
                }),
            );

            const said = await catchConsole(() => initCommand([]));

            const written = JSON.parse(fs.readFileSync("package.json", "utf-8"));
            expect(written.name).toBe("mine");
            expect(written.scripts).toEqual({ build: "tsc" });
            expect(written.fcm).toEqual({ packages: ["./a.tgz"], registry: "https://r.test/" });
            expect(said).not.toContain("Created package.json");
        });
    }, 60_000);

    test("what is new comes after the list of the file: the order of the list is the order of the manager", async () => {
        await changeWorkDir(dir(), async () => {
            archive("z.tgz", true, "cli.z");
            archive("a.tgz", true, "cli.a");
            fs.writeFileSync("package.json", JSON.stringify({ name: "mine", fcm: { packages: ["./z.tgz"] } }));

            await catchConsole(() => initCommand(["./a.tgz", "./z.tgz"]));

            const written = JSON.parse(fs.readFileSync("package.json", "utf-8"));
            expect(written.fcm.packages).toEqual(["./z.tgz", "./a.tgz"]);
        });
    }, 60_000);

    test("packages that do not install: the error is the error of the install and no package.json is written", async () => {
        await changeWorkDir(dir(), async () => {
            archive("nameless.tgz", false);

            const { error } = await failing(() => initCommand(["./nameless.tgz"]));

            expect(isFcmError(error, "INSTALL_FAILED")).toBe(true);
            expect(fs.existsSync("package.json")).toBe(false);
        });
    }, 60_000);

    test("packages that do not install leave the package.json that was there as it was", async () => {
        await changeWorkDir(dir(), async () => {
            archive("nameless.tgz", false);
            const before = JSON.stringify({ name: "mine", fcm: { packages: [] } });
            fs.writeFileSync("package.json", before);

            const { error } = await failing(() => initCommand(["./nameless.tgz"]));

            expect(isFcmError(error, "INSTALL_FAILED")).toBe(true);
            expect(fs.readFileSync("package.json", "utf-8")).toBe(before);
        });
    }, 60_000);
});

describe("fcm prune", () => {
    test("the record of the configured list stays, the earlier ones are removed and named", async () => {
        await changeWorkDir(dir(), async () => {
            archive("a.tgz");
            archive("b.tgz", true, "cli.other");
            fs.writeFileSync("package.json", JSON.stringify({ name: "mine", fcm: { packageManager: "npm" } }));
            await catchConsole(() => initCommand(["./a.tgz"]));
            await catchConsole(() => initCommand(["./b.tgz"]));
            const caches = () => fs.readdirSync(".fcm").filter((name) => /^[a-f0-9]{64}$/.test(name));
            const before = caches();
            expect(before).toHaveLength(2);

            const said = await catchConsole(() => pruneCommand([]));

            const after = caches();
            expect(after).toHaveLength(1);
            const gone = before.filter((name) => !after.includes(name));
            expect(said.join("\n")).toContain("Removed 1:");
            expect(said.join("\n")).toContain(path.join(".fcm", gone[0] as string));
            // The commands still find what the list stands on, and build nothing.
            await catchConsole(() => resolveCommand([U, "--fields", "title"]));
            expect(caches()).toEqual(after);
            expect((await catchConsole(() => pruneCommand([]))).join("\n")).toContain("Nothing to remove");
            const json = await catchConsole(() => pruneCommand(["--json"]));
            expect(JSON.parse(json.join("\n"))).toEqual([]);
        });
    }, 120_000);

    test("no packages configured: an error, and nothing is removed", async () => {
        await changeWorkDir(dir(), async () => {
            fs.writeFileSync("package.json", JSON.stringify({ name: "mine" }));
            fs.mkdirSync(path.join(".fcm", "a".repeat(64)), { recursive: true });
            await expect(pruneCommand([])).rejects.toThrow("No FHIR packages configured");
            expect(fs.existsSync(path.join(".fcm", "a".repeat(64)))).toBe(true);
        });
    });
});

describe("fcm resolve", () => {
    test("not found is said for a url that is not there — and only for it", async () => {
        await changeWorkDir(dir(), async () => {
            archive("a.tgz");
            await catchConsole(() => initCommand(["./a.tgz"]));

            const found = await catchConsole(() => resolveCommand([U, "--fields", "title"]));
            expect(JSON.parse(found.join("\n"))).toEqual({ title: "from the archive" });

            // The command says it by throwing; printing it is for the one who runs the command.
            const absent = await failing(() => resolveCommand([`${U}-absent`]));
            expect(isFcmError(absent.error, "NOT_FOUND")).toBe(true);
            expect((absent.error as Error).message).toBe(`Resource not found: ${U}-absent`);
            expect(absent.said).toEqual([]);

            // The url is there, the file of the resource is broken: an error of its own.
            const [file] = filesNamed(process.cwd(), FILE).filter((at) => at.includes("node_modules"));
            expect(file).toBeDefined();
            fs.writeFileSync(String(file), "{");
            const broken = await failing(() => resolveCommand([U]));
            expect(isFcmError(broken.error, "READ_FAILED")).toBe(true);
            expect(broken.said.join("\n")).not.toContain("not found");
        });
    }, 60_000);
});

// One run of the CLI is `run(args)`: what it prints and the code it ends with. A command never
// ends the process and never asks whether it runs under a test, so what is checked here is
// what a user gets.
describe("fcm: a run, its output and its exit code", () => {
    const ran = async (args: string[]): Promise<{ code: number | undefined; said: string[] }> => {
        let code: number | undefined;
        const said = await catchConsole(async () => {
            code = await run(args);
        });
        return { code, said };
    };

    test("help and the version end with 0; an unknown command with 1 and one error", async () => {
        await changeWorkDir(dir(), async () => {
            for (const args of [[], ["--help"], ["-h"]]) {
                const help = await ran(args);
                expect(help.code).toBe(0);
                expect(help.said.join("\n")).toContain("Usage: fcm <command> [options]");
                expect(help.said.join("\n")).not.toContain("ERROR");
            }
            const own = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "../../../package.json"), "utf-8"));
            for (const args of [["--version"], ["-v"]]) {
                expect(await ran(args)).toEqual({ code: 0, said: [own.version] });
            }
            // `constructor` and `toString` are keys of every object, not commands of the table
            for (const command of ["nope", "constructor", "toString", "__proto__"]) {
                expect(await ran([command])).toEqual({
                    code: 1,
                    said: [`ERROR: Error: Unknown command '${command}'\nRun 'fcm --help' for usage information`],
                });
            }
        });
    });

    test("a command that cannot do its work ends with 1 and says why, once", async () => {
        await changeWorkDir(dir(), async () => {
            const nothing = "ERROR: Error: No FHIR packages configured\nRun 'fcm init' first to initialize packages";
            for (const command of ["list", "search", "resolve", "prune"]) {
                const args = command === "resolve" ? [command, U] : [command];
                expect(await ran(args)).toEqual({ code: 1, said: [nothing] });
            }
            expect(await ran(["init"])).toEqual({
                code: 1,
                said: [
                    "ERROR: Error: No packages specified\nUsage: fcm init [packages...]\nExample: fcm init hl7.fhir.r4.core hl7.fhir.us.core@5.0.1",
                ],
            });
            expect(await ran(["resolve"])).toEqual({
                code: 1,
                said: [
                    "ERROR: Error: Canonical URL required\nUsage: fcm resolve <canonical-url> [--fields field1,field2]\nExample: fcm resolve http://hl7.org/fhir/StructureDefinition/Patient",
                ],
            });
            expect(await ran(["searchparam", "Patient"])).toEqual({
                code: 1,
                said: ["ERROR: Error: No package.json found. Run 'fcm init' to initialize a project."],
            });
            // Nothing to look up is not an error: the command says how it is used.
            const usage = await ran(["searchparam"]);
            expect(usage.code).toBe(0);
            expect(usage.said.join("\n")).toContain("Usage: fcm searchparam <resourceType> [options]");
            expect(fs.readdirSync(".")).toEqual([]);
        });
    });

    test("what is not there is named: a resource, a package to list, a package to search in", async () => {
        await changeWorkDir(dir(), async () => {
            archive("a.tgz");
            expect((await ran(["init", "./a.tgz"])).code).toBe(0);

            const found = await ran(["resolve", U, "--fields", "title"]);
            expect(found.code).toBe(0);
            expect(JSON.parse(found.said.join("\n"))).toEqual({ title: "from the archive" });

            expect(await ran(["resolve", `${U}-absent`])).toEqual({
                code: 1,
                said: [`ERROR: Error: Resource not found: ${U}-absent`],
            });
            expect(await ran(["list", "absent.pkg"])).toEqual({
                code: 1,
                said: ["ERROR: Error: Package 'absent.pkg' not found\nAvailable packages:\n  - cli.pkg"],
            });
            expect(await ran(["search", "--package", "absent.pkg"])).toEqual({
                code: 1,
                said: ["ERROR: Error: Package 'absent.pkg' not found"],
            });
            const listed = await ran(["list", "cli.pkg", "--json"]);
            expect(listed.code).toBe(0);
            expect(listed.said.join("\n")).toContain(U);
        });
    }, 60_000);

    // The entry itself, as a process: the code and the two streams a shell sees. NODE_ENV is
    // set both ways — it changes nothing.
    test("the entry ends the process with the code of the run", async () => {
        await changeWorkDir(dir(), async () => {
            const entry = path.join(import.meta.dir, "../../../src/cli/index.ts");
            const fcm = async (args: string[], nodeEnv: string) => {
                const child = Bun.spawn([process.execPath, entry, ...args], {
                    stdout: "pipe",
                    stderr: "pipe",
                    env: { ...process.env, NODE_ENV: nodeEnv },
                });
                const [out, err, code] = await Promise.all([
                    new Response(child.stdout).text(),
                    new Response(child.stderr).text(),
                    child.exited,
                ]);
                return { code, out, err };
            };
            const own = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "../../../package.json"), "utf-8"));
            for (const nodeEnv of ["test", "production"]) {
                expect(await fcm(["--version"], nodeEnv)).toEqual({ code: 0, out: `${own.version}\n`, err: "" });
                expect(await fcm(["nope"], nodeEnv)).toEqual({
                    code: 1,
                    out: "",
                    err: "Error: Unknown command 'nope'\nRun 'fcm --help' for usage information\n",
                });
                expect(await fcm(["list"], nodeEnv)).toEqual({
                    code: 1,
                    out: "",
                    err: "Error: No FHIR packages configured\nRun 'fcm init' first to initialize packages\n",
                });
            }
        });
    }, 60_000);
});
