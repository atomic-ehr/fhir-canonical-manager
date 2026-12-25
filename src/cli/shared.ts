import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_WORKING_DIR } from "../constants.js";
import { isMissingFile } from "../errors.js";
import type { Config, PackageManager } from "../index.js";

// What the commands share: the arguments, the package.json of the project, the version of fcm.
// Nothing here runs on import — the entry is index.ts.

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const packageJsonPath = path.join(__dirname, "..", "..", "package.json");

/**
 * The version of fcm: the one its own package.json says. A package.json that cannot be read
 * or names no version is an error — no version is made up.
 */
export function readVersion(file: string = packageJsonPath): string {
    let version: unknown;
    try {
        version = JSON.parse(fs.readFileSync(file, "utf-8")).version;
    } catch (error) {
        throw new Error(`Cannot read the version of fcm from ${file}`, { cause: error });
    }
    if (typeof version !== "string" || version === "") {
        throw new Error(`${file} names no version of fcm`);
    }
    return version;
}

export function parseArgs(args: string[]): {
    positional: string[];
    options: Record<string, string | boolean>;
} {
    const positional: string[] = [];
    const options: Record<string, string | boolean> = {};

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg?.startsWith("--")) {
            const key = arg.slice(2);
            const nextArg = args[i + 1];
            if (nextArg && !nextArg.startsWith("--")) {
                options[key] = nextArg;
                i++;
            } else {
                options[key] = true;
            }
        } else if (arg?.startsWith("-")) {
            // Handle short aliases
            switch (arg) {
                case "-sd":
                    options.resourceType = "StructureDefinition";
                    break;
                case "-cs":
                    options.resourceType = "CodeSystem";
                    break;
                case "-vs":
                    options.resourceType = "ValueSet";
                    break;
                default: {
                    // Handle other single-letter flags
                    const key = arg.slice(1);
                    const nextArg = args[i + 1];
                    if (nextArg && !nextArg.startsWith("-")) {
                        options[key] = nextArg;
                        i++;
                    } else {
                        options[key] = true;
                    }
                }
            }
        } else if (arg) {
            positional.push(arg);
        }
    }

    return { positional, options };
}

const PACKAGE_MANAGERS: readonly PackageManager[] = ["bun", "npm"];

/**
 * The `fcm` section as the commands read it: `packages` a list of strings, `registry` a
 * string, `packageManager` one the manager knows. Anything else is an error that names the
 * field — a value of another shape is not read as "not set": `fcm init` would write the
 * section again without it.
 */
const checkFcmSection = (packageJson: Record<string, unknown>, where: string): void => {
    const fcm = packageJson.fcm;
    if (fcm === undefined) return;
    if (typeof fcm !== "object" || fcm === null || Array.isArray(fcm)) {
        throw new Error(`${where}: "fcm" is not an object`);
    }
    const { packages, registry, packageManager } = fcm as Record<string, unknown>;
    if (packages !== undefined && !(Array.isArray(packages) && packages.every((p) => typeof p === "string"))) {
        throw new Error(`${where}: "fcm.packages" is not a list of strings`);
    }
    if (registry !== undefined && typeof registry !== "string") {
        throw new Error(`${where}: "fcm.registry" is not a string`);
    }
    // An empty address is not "the default one": the default is for a field that is not there.
    if (typeof registry === "string" && registry.trim() === "") {
        throw new Error(`${where}: "fcm.registry" is empty — name a registry or leave the field out`);
    }
    if (packageManager !== undefined && !PACKAGE_MANAGERS.includes(packageManager as PackageManager)) {
        throw new Error(`${where}: "fcm.packageManager" is not one of ${PACKAGE_MANAGERS.join(", ")}`);
    }
};

/**
 * The package.json of the current folder, or null when there is none. One that is there and
 * cannot be read, is not a JSON object, or has an `fcm` section of another shape, is an
 * error: a command must not take a broken file for "nothing configured" — `fcm init` would
 * write a new one over it.
 */
export async function loadPackageJson(): Promise<any> {
    const packagePath = path.join(process.cwd(), "package.json");
    let content: string;
    try {
        content = fs.readFileSync(packagePath, "utf-8");
    } catch (error) {
        if (isMissingFile(error)) return null;
        throw new Error(`Cannot read ${packagePath}`, { cause: error });
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch (error) {
        throw new Error(`${packagePath} is not JSON: ${error instanceof Error ? error.message : String(error)}`, {
            cause: error,
        });
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error(`${packagePath} is not a JSON object`);
    }
    checkFcmSection(parsed as Record<string, unknown>, packagePath);
    return parsed;
}

export async function savePackageJson(data: any): Promise<void> {
    const packagePath = path.join(process.cwd(), "package.json");
    fs.writeFileSync(packagePath, `${JSON.stringify(data, null, 2)}\n`);
}

/**
 * The configuration every command gives the manager: the `fcm` section of the package.json
 * (checked by `loadPackageJson`), and the folder of the CLI inside the project as the working
 * folder. One function for all the commands — the same settings are the same cache.
 */
export function getConfigFromPackageJson(packageJson: any): Config {
    const fcm = packageJson?.fcm ?? {};
    return {
        packages: fcm.packages ?? [],
        workingDir: path.join(process.cwd(), CLI_WORKING_DIR),
        ...(fcm.registry !== undefined ? { registry: fcm.registry } : {}),
        ...(fcm.packageManager !== undefined ? { packageManager: fcm.packageManager } : {}),
    };
}
