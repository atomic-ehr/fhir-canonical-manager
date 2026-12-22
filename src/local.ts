import * as afs from "node:fs/promises";
import * as Path from "node:path";
import { FcmError } from "./errors.js";
import { byName, ensureDir, fileExists } from "./fs/index.js";
import { isPathSpec, parsePackageRef } from "./manager/package-spec.js";
import type { IndexFile, IndexFileEntry, LocalPackageConfig, PackageId } from "./types/index.js";

interface FhirResource {
    resourceType?: string;
    id?: string;
    url?: string;
    version?: string;
    kind?: string;
    type?: string;
}

const generateIndexJson = async (targetPath: string): Promise<void> => {
    const files: IndexFileEntry[] = [];
    // By name, not as the disk lists them: the index written is the same on every machine.
    const entries = (await afs.readdir(targetPath, { withFileTypes: true })).sort(byName);

    for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!entry.name.endsWith(".json")) continue;
        if (entry.name === "package.json" || entry.name === ".index.json") continue;

        const filePath = Path.join(targetPath, entry.name);

        try {
            const content = await afs.readFile(filePath, "utf-8");
            const resource: FhirResource = JSON.parse(content);

            if (!resource.resourceType || !resource.id) continue;

            const indexEntry: IndexFileEntry = {
                filename: entry.name,
                resourceType: resource.resourceType,
                id: resource.id,
            };

            if (resource.url) indexEntry.url = resource.url;
            if (resource.version) indexEntry.version = resource.version;

            if (resource.resourceType === "StructureDefinition") {
                if (resource.kind) indexEntry.kind = resource.kind;
                if (resource.type) indexEntry.type = resource.type;
            }

            files.push(indexEntry);
        } catch (e) {
            // A local folder is a package the caller named: a file in it that cannot be read is
            // an error, not a resource that silently is not there.
            throw new FcmError("INSTALL_FAILED", `Cannot read ${filePath} of the local package ${targetPath}`, {
                cause: e,
            });
        }
    }

    if (files.length === 0) {
        throw new FcmError("INSTALL_FAILED", `No valid FHIR resources found in folder: ${targetPath}`);
    }

    const indexFile: IndexFile = {
        "index-version": 1,
        files,
    };

    await afs.writeFile(Path.join(targetPath, ".index.json"), JSON.stringify(indexFile, null, 2));
};

export const installLocalFolder = async (config: LocalPackageConfig, destPath: string): Promise<PackageId> => {
    const { name, version, path: sourcePath } = config;

    if (!(await fileExists(sourcePath))) {
        throw new FcmError("INSTALL_FAILED", `Local package folder not found: ${sourcePath}`);
    }

    const nodeModulesPath = Path.join(destPath, "node_modules");
    const targetPath = name.startsWith("@")
        ? Path.join(nodeModulesPath, ...name.split("/"))
        : Path.join(nodeModulesPath, name);

    await afs.rm(targetPath, { recursive: true, force: true });

    await ensureDir(Path.dirname(targetPath));

    await afs.cp(sourcePath, targetPath, { recursive: true });

    const packageJsonPath = Path.join(targetPath, "package.json");
    let packageJson: Record<string, unknown>;
    if (await fileExists(packageJsonPath)) {
        packageJson = JSON.parse(await afs.readFile(packageJsonPath, "utf-8"));
        packageJson.name = packageJson.name ?? name;
        packageJson.version = packageJson.version ?? version;
        packageJson.private = true;
    } else {
        packageJson = {
            name,
            version,
            private: true,
        };
    }

    if (!packageJson.dependencies) {
        packageJson.dependencies = {};
    }

    const dependencyMap = packageJson.dependencies as Record<string, string>;
    if (config.dependencies) {
        for (const dep of config.dependencies) {
            const trimmed = dep.trim();
            if (isPathSpec(trimmed)) {
                throw new FcmError(
                    "INVALID_PACKAGE_REF",
                    `A dependency of a local package is a package of the registry (name@version), not a path: ${dep}`,
                );
            }
            // A package named by its address has no name to write here: it is installed as it
            // is given, and the manifest of the local package does not list it.
            if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) continue;
            // Anything else is name@version, or an error — not a dependency left out.
            const parsed = parsePackageRef(trimmed);
            if (!dependencyMap[parsed.name]) {
                dependencyMap[parsed.name] = parsed.version;
            }
        }
    }

    await afs.writeFile(packageJsonPath, JSON.stringify(packageJson, null, 2));

    const indexJsonPath = Path.join(targetPath, ".index.json");
    if (!(await fileExists(indexJsonPath))) {
        await generateIndexJson(targetPath);
    }

    return { name, version };
};
