import * as path from "node:path";
import { addressNamesWhoAsks } from "../cache.js";
import { DEFAULT_REGISTRY } from "../constants.js";
import { CanonicalManager } from "../index.js";
import { isAddressSpec } from "../manager/package-spec.js";
import { getConfigFromPackageJson, loadPackageJson, parseArgs, savePackageJson } from "./index.js";

const withSlash = (registry: string): string => (registry.endsWith("/") ? registry : `${registry}/`);

// An address the command was given goes into package.json as it was given — a file of the
// project, read by whoever reads the project. One that names who asks is said, by the field
// it went into and never by its text.
const namesWhoAsks = (address: string): boolean => {
    try {
        return addressNamesWhoAsks(new URL(address));
    } catch {
        return false;
    }
};

/**
 * `fcm init [packages...] [--registry url]`: the packages are installed and indexed by the
 * manager — the same way a program gets them (`Config.packages`, `registry`, `packageManager`
 * of the `fcm` section), into the folder of the CLI inside the project (`.fcm`), not into
 * `node_modules` of the project. The package.json is written only when that worked: a list that does not install
 * is not left behind. A package.json that is there and cannot be read is an error
 * (`loadPackageJson`), never replaced.
 */
export async function initCommand(args: string[]): Promise<void> {
    const { positional, options } = parseArgs(args);
    // `--registry` with no address after it (or an empty one) is not "the default registry".
    if (options.registry !== undefined && (typeof options.registry !== "string" || options.registry.trim() === "")) {
        throw new Error("--registry needs an address: fcm init <packages...> --registry <url>");
    }
    const registry = options.registry;

    const existing = await loadPackageJson();
    const packageJson = existing ?? { name: path.basename(process.cwd()), version: "1.0.0", type: "module" };
    // The shape of the section is checked by loadPackageJson: a list that is there is a list.
    const fcm = { ...(packageJson.fcm ?? {}) };
    const listed: string[] = fcm.packages ?? [];

    if (positional.length === 0 && listed.length === 0) {
        console.error("Error: No packages specified");
        console.error("Usage: fcm init [packages...]");
        console.error("Example: fcm init hl7.fhir.r4.core hl7.fhir.us.core@5.0.1");
        if (process.env.NODE_ENV === "test") {
            throw new Error("No packages specified");
        }
        process.exit(1);
    }

    // The list of the file first, in its order, then what is new: the order is the order of
    // the manager (the cache key, a tie between two packages).
    fcm.packages = [...new Set([...listed, ...positional])];
    if (registry) fcm.registry = withSlash(registry);
    else if (fcm.registry === undefined) fcm.registry = DEFAULT_REGISTRY;
    const next = { ...packageJson, fcm };

    console.log("Installing FHIR packages and building the index...");
    const manager = CanonicalManager(getConfigFromPackageJson(next));
    let installed: { name: string; version: string }[];
    try {
        // What the command names is added, so it is asked again: `fcm init name` takes the
        // latest version there is now, an address what it serves now. The list of the file
        // alone is built as it was written down.
        if (positional.length > 0) await manager.addPackages(...positional);
        else await manager.init();
        installed = await manager.packages();
    } finally {
        await manager.destroy();
    }

    await savePackageJson(next);
    if (!existing) {
        console.log("Created package.json");
    }
    const written = [
        ...(registry !== undefined && namesWhoAsks(registry) ? ["fcm.registry"] : []),
        ...(positional.some((spec) => isAddressSpec(spec) && namesWhoAsks(spec)) ? ["fcm.packages"] : []),
    ];
    if (written.length > 0) {
        console.error(
            `Warning: package.json now holds an address with a user name, a password or a query (${written.join(", ")}) — whoever reads the file reads them.`,
        );
    }

    console.log("\nInstalled packages:");
    for (const pkg of installed) {
        console.log(`  ${pkg.name}@${pkg.version}`);
    }
    console.log("\nInitialization complete!");
}
