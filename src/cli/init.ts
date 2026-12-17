import { exec } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_REGISTRY } from "../constants.js";
import { CanonicalManager } from "../index.js";
import { loadPackageJson, parseArgs, savePackageJson } from "./index.js";

const execAsync = promisify(exec);

export async function initCommand(args: string[]): Promise<void> {
    const { positional, options } = parseArgs(args);
    const packages = positional;
    const registry = options.registry as string | undefined;

    // Load or create package.json
    let packageJson = await loadPackageJson();
    const isNewPackageJson = !packageJson;

    if (!packageJson) {
        // Create minimal package.json
        packageJson = {
            name: path.basename(process.cwd()),
            version: "1.0.0",
            type: "module",
        };
    }

    // Initialize fcm config
    if (!packageJson.fcm) {
        packageJson.fcm = {
            packages: [],
            registry: registry ? (registry.endsWith("/") ? registry : `${registry}/`) : DEFAULT_REGISTRY,
        };
    }

    // If no packages specified, use packages from config
    const packagesToInstall = packages.length > 0 ? packages : packageJson.fcm.packages;

    if (packagesToInstall.length === 0) {
        console.error("Error: No packages specified");
        console.error("Usage: fcm init [packages...]");
        console.error("Example: fcm init hl7.fhir.r4.core hl7.fhir.us.core@5.0.1");
        if (process.env.NODE_ENV === "test") {
            throw new Error("No packages specified");
        }
        process.exit(1);
    }

    // Update fcm packages list (merge with existing)
    const existingPackages = new Set(packageJson.fcm.packages);
    packagesToInstall.forEach((pkg: string) => {
        existingPackages.add(pkg);
    });
    packageJson.fcm.packages = Array.from(existingPackages);

    // Update registry if provided, ensuring it ends with /
    if (registry) {
        packageJson.fcm.registry = registry.endsWith("/") ? registry : `${registry}/`;
    }

    // Initialize dependencies if not present
    if (!packageJson.dependencies) {
        packageJson.dependencies = {};
    }

    // Save package.json
    await savePackageJson(packageJson);

    if (isNewPackageJson) {
        console.log("Created package.json");
    }

    // Install packages using npm
    console.log("Installing FHIR packages...");

    for (const pkg of packagesToInstall) {
        console.log(`Installing ${pkg}...`);
        try {
            const command = packageJson.fcm.registry
                ? `npm install ${pkg} --registry ${packageJson.fcm.registry}`
                : `npm install ${pkg}`;

            await execAsync(command, {
                cwd: process.cwd(),
                maxBuffer: 10 * 1024 * 1024, // 10MB buffer
            });
        } catch (error) {
            console.error(`Failed to install ${pkg}`);
            throw error;
        }
    }

    // Initialize CanonicalManager to build cache
    console.log("Building package index...");
    console.log("Registry", packageJson?.fcm?.registry);
    const manager = CanonicalManager({
        packages: packageJson.fcm.packages,
        workingDir: process.cwd(),
        registry: packageJson.fcm.registry,
    });

    await manager.init();

    // Show summary
    const installedPackages = await manager.packages();
    console.log("\nInstalled packages:");
    installedPackages.forEach((pkg) => {
        console.log(`  ${pkg.name}@${pkg.version}`);
    });

    await manager.destroy();
    console.log("\nInitialization complete!");
}
