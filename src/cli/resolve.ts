import { isFcmError, isNotFound } from "../errors.js";
import { CanonicalManager } from "../index.js";
import { getConfigFromPackageJson, loadPackageJson, parseArgs } from "./index.js";

export async function resolveCommand(args: string[]): Promise<void> {
    const { positional, options } = parseArgs(args);
    const url = positional[0];
    const fields = options.fields as string | undefined;

    if (!url) {
        console.error("Error: Canonical URL required");
        console.error("Usage: fcm resolve <canonical-url> [--fields field1,field2]");
        console.error("Example: fcm resolve http://hl7.org/fhir/StructureDefinition/Patient");
        if (process.env.NODE_ENV === "test") {
            throw new Error("Canonical URL required");
        }
        process.exit(1);
    }

    // Load config from package.json
    const packageJson = await loadPackageJson();
    if (!packageJson?.fcm?.packages || packageJson.fcm.packages.length === 0) {
        console.error("Error: No FHIR packages configured");
        console.error("Run 'fcm init' first to initialize packages");
        if (process.env.NODE_ENV === "test") {
            throw new Error("No FHIR packages configured");
        }
        process.exit(1);
    }

    const config = getConfigFromPackageJson(packageJson);
    const manager = CanonicalManager(config as any);
    await manager.init();

    try {
        // Resolve the resource
        const resource = await manager.resolve(url);

        if (fields) {
            // Extract only specified fields
            const fieldList = fields.split(",").map((f) => f.trim());
            const filtered: any = {};

            fieldList.forEach((field) => {
                if (field in resource) {
                    filtered[field] = resource[field];
                }
            });

            console.log(JSON.stringify(filtered, null, 2));
        } else {
            // Output full resource
            console.log(JSON.stringify(resource, null, 2));
        }
    } catch (error) {
        // "Not found" is said only for the two errors that mean it. Any other one — a file
        // that cannot be read, a question with more than one answer — is thrown as it is and
        // printed with its own message.
        if (!isNotFound(error)) throw error;
        console.error(
            isFcmError(error, "NOT_FOUND") ? `Error: Resource not found: ${url}` : `Error: ${(error as Error).message}`,
        );
        if (process.env.NODE_ENV === "test") {
            throw error;
        }
        process.exit(1);
    } finally {
        await manager.destroy();
    }
}
