#!/usr/bin/env node

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isMissingFile } from "../errors.js";
import type { Config } from "../index.js";

// Command handlers
import { initCommand } from "./init.js";
import { listCommand } from "./list.js";
import { resolveCommand } from "./resolve.js";
import { searchCommand } from "./search.js";
import { searchParamCommand } from "./searchparam.js";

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

function showHelp() {
    console.log(`
fcm - FHIR Canonical Manager CLI

Usage: fcm <command> [options]

Commands:
  init         Initialize FHIR packages in current directory
  list         List packages or resources
  search       Search for resources
  resolve      Get a resource by canonical URL
  searchparam  Display search parameters for a resource type

Options:
  --help     Show help
  --version  Show version

Examples:
  fcm init hl7.fhir.r4.core
  fcm list
  fcm search Patient
  fcm resolve http://hl7.org/fhir/StructureDefinition/Patient
  fcm searchparam Patient
`);
}

async function main() {
    const args = process.argv.slice(2);
    const command = args[0];

    if (!command || command === "--help" || command === "-h") {
        showHelp();
        if (process.env.NODE_ENV === "test") {
            return;
        }
        process.exit(0);
    }

    if (command === "--version" || command === "-v") {
        try {
            console.log(readVersion());
        } catch (error) {
            console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
            if (process.env.NODE_ENV === "test") {
                throw error;
            }
            process.exit(1);
        }
        if (process.env.NODE_ENV === "test") {
            return;
        }
        process.exit(0);
    }

    const commands: Record<string, (args: string[]) => Promise<void>> = {
        init: initCommand,
        list: listCommand,
        search: searchCommand,
        resolve: resolveCommand,
        searchparam: searchParamCommand,
    };

    if (!commands[command]) {
        console.error(`Error: Unknown command '${command}'`);
        console.error(`Run 'fcm --help' for usage information`);
        if (process.env.NODE_ENV === "test") {
            throw new Error(`Unknown command '${command}'`);
        }
        process.exit(1);
    }

    try {
        await commands[command](args.slice(1));
    } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        if (process.env.NODE_ENV === "test") {
            throw error;
        }
        process.exit(1);
    }
}

// Export utility functions for commands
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

/**
 * The package.json of the current folder, or null when there is none. One that is there and
 * cannot be read, or is not a JSON object, is an error: a command must not take a broken
 * file for "nothing configured" — `fcm init` would write a new one over it.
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
    return parsed;
}

export async function savePackageJson(data: any): Promise<void> {
    const packagePath = path.join(process.cwd(), "package.json");
    fs.writeFileSync(packagePath, `${JSON.stringify(data, null, 2)}\n`);
}

export function getConfigFromPackageJson(packageJson: any): Partial<Config> {
    const fcm = packageJson?.fcm || {};
    return {
        packages: fcm.packages || [],
        registry: fcm.registry,
        packageManager: fcm.packageManager,
        workingDir: process.cwd(),
    };
}

main();
