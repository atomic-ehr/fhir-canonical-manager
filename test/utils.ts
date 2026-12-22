import * as afs from "node:fs";
import * as Path from "node:path";
import { cacheRecordPaths, settingsKeyPart } from "../src/cache";
import { DEFAULT_REGISTRY } from "../src/constants";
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

// The key of the record a manager with the default settings builds over these packages.
const keyParts = (packages: string[]) => [
    ...packages,
    settingsKeyPart({ registry: DEFAULT_REGISTRY, packageIndex: "use", skipLocalDependencyInstall: false }),
];

export const writeNpmPackageJson = async (packageManager: PackageManager, packages: string[], content: any) => {
    const { npmPackagePath, npmRootPackageJsonFile } = cacheRecordPaths(
        process.cwd(),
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
    } = cacheRecordPaths(process.cwd(), packageManager, keyParts(packages));
    // No lock file is written beside the record, so the record names none.
    content.cacheKey = cacheKey; // Required for cache validation
    afs.mkdirSync(cacheRecordPath, { recursive: true });
    afs.writeFileSync(cacheIndex, JSON.stringify(content, null, 2));
};
