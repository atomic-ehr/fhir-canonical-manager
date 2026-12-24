import * as path from "node:path";
import { CanonicalManager } from "../index.js";
import { getConfigFromPackageJson, loadPackageJson, parseArgs } from "./index.js";

/**
 * `fcm prune`: removes from `.fcm/` what the packages of the `fcm` section no longer use — the
 * records of earlier package lists and the copies kept for them — and says what it removed.
 */
export async function pruneCommand(args: string[]): Promise<void> {
    const { options } = parseArgs(args);
    const isJson = options.json === true;

    const packageJson = await loadPackageJson();
    if (!packageJson?.fcm?.packages || packageJson.fcm.packages.length === 0) {
        console.error("Error: No FHIR packages configured");
        console.error("Run 'fcm init' first to initialize packages");
        if (process.env.NODE_ENV === "test") {
            throw new Error("No FHIR packages configured");
        }
        process.exit(1);
    }

    const manager = CanonicalManager(getConfigFromPackageJson(packageJson));
    // What stays is what the configured list stands on: its record is found or built first.
    await manager.init();
    try {
        const removed = await manager.prune();
        if (isJson) {
            console.log(JSON.stringify(removed, null, 2));
        } else if (removed.length === 0) {
            console.log("Nothing to remove");
        } else {
            console.log(`Removed ${removed.length}:`);
            for (const removedPath of removed) {
                console.log(`  ${path.relative(process.cwd(), removedPath)}`);
            }
        }
    } finally {
        await manager.destroy();
    }
}
