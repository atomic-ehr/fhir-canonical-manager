import * as afs from "node:fs";
import * as Path from "node:path";
import { cacheRecordPaths, settingsKeyPart } from "../src/cache";
import { CLI_WORKING_DIR, DEFAULT_REGISTRY } from "../src/constants";
import type { PackageManager } from "../src/types";

export const catchConsole = async (action: () => Promise<void>): Promise<string[]> => {
    const consoleOutput: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args) => consoleOutput.push(args.join(" "));
    console.error = (...args) => consoleOutput.push(`ERROR: ${args.join(" ")}`);
    try {
        await action();
    } finally {
        console.log = originalLog;
        console.error = originalError;
    }
    return consoleOutput;
};

export const changeWorkDir = async (dir: string, action: () => Promise<void>, removeDir = true) => {
    const originalCwd = process.cwd();
    try {
        afs.mkdirSync(dir, { recursive: true });
        process.chdir(dir);
        await action();
    } finally {
        process.chdir(originalCwd);
        if (removeDir && afs.existsSync(dir)) {
            afs.rmSync(dir, { recursive: true, force: true });
        }
    }
};

export const writePackage = async (content: any) => {
    afs.writeFileSync("package.json", JSON.stringify(content, null, 2));
};

// Where the commands of the CLI keep the manager's files: its folder inside the project.
const cliWorkingDir = () => Path.join(process.cwd(), CLI_WORKING_DIR);

// The key of the record a manager with the default settings builds over these packages.
const keyParts = (packages: string[]) => [
    ...packages,
    settingsKeyPart({ registry: DEFAULT_REGISTRY, packageIndex: "use", skipLocalDependencyInstall: false }),
];

export const writeNpmPackageJson = async (packageManager: PackageManager, packages: string[], content: any) => {
    const { npmPackagePath, npmRootPackageJsonFile } = cacheRecordPaths(
        cliWorkingDir(),
        packageManager,
        keyParts(packages),
    );
    afs.mkdirSync(npmPackagePath, { recursive: true });
    afs.mkdirSync(Path.join(npmPackagePath, "node_modules"), { recursive: true });
    afs.writeFileSync(npmRootPackageJsonFile, JSON.stringify(content, null, 2));
};

export const writeCacheIndex = async (packageManager: PackageManager, packages: string[], content: any) => {
    const {
        cacheIndexFile: cacheIndex,
        cacheRecordPath,
        cacheKey,
    } = cacheRecordPaths(cliWorkingDir(), packageManager, keyParts(packages));
    // No lock file is written beside the record, so the record names none.
    content.cacheKey = cacheKey; // Required for cache validation
    afs.mkdirSync(cacheRecordPath, { recursive: true });
    afs.writeFileSync(cacheIndex, JSON.stringify(content, null, 2));
};

// A tar of text files (ustar, no gzip): the archive of a package, written by a test.
export const tarOf = (files: Record<string, string>): Uint8Array => {
    const enc = new TextEncoder();
    const blocks: Uint8Array[] = [];
    for (const [name, text] of Object.entries(files)) {
        const data = enc.encode(text);
        const header = new Uint8Array(512);
        header.set(enc.encode(name), 0);
        header.set(enc.encode("0000644\0"), 100);
        header.set(enc.encode("0000000\0"), 108);
        header.set(enc.encode("0000000\0"), 116);
        header.set(enc.encode(`${data.length.toString(8).padStart(11, "0")}\0`), 124);
        header.set(enc.encode("00000000000\0"), 136);
        header.set(enc.encode("        "), 148);
        header[156] = "0".charCodeAt(0);
        header.set(enc.encode("ustar\0"), 257);
        header.set(enc.encode("00"), 263);
        let sum = 0;
        for (const b of header) sum += b;
        header.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
        blocks.push(header, data, new Uint8Array((512 - (data.length % 512)) % 512));
    }
    blocks.push(new Uint8Array(1024));
    const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
    let at = 0;
    for (const b of blocks) {
        out.set(b, at);
        at += b.length;
    }
    return out;
};
