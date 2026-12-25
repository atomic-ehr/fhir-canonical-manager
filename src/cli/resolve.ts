import { FcmError, isFcmError } from "../errors.js";
import { createCanonicalManager } from "../index.js";
import { getConfigFromPackageJson, loadPackageJson, parseArgs } from "./shared.js";

export async function resolveCommand(args: string[]): Promise<void> {
    const { positional, options } = parseArgs(args);
    const url = positional[0];
    const fields = options.fields as string | undefined;

    if (!url) {
        throw new Error(
            "Canonical URL required\nUsage: fcm resolve <canonical-url> [--fields field1,field2]\nExample: fcm resolve http://hl7.org/fhir/StructureDefinition/Patient",
        );
    }

    // Load config from package.json
    const packageJson = await loadPackageJson();
    if (!packageJson?.fcm?.packages || packageJson.fcm.packages.length === 0) {
        throw new Error("No FHIR packages configured\nRun 'fcm init' first to initialize packages");
    }

    const config = getConfigFromPackageJson(packageJson);
    const manager = createCanonicalManager(config);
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
        // "Not found" is said only for the error that means it. Any other one — a file that
        // cannot be read, a question with more than one answer, a version that is not loaded —
        // is thrown as it is and printed with its own message.
        if (isFcmError(error, "NOT_FOUND")) {
            throw new FcmError("NOT_FOUND", `Resource not found: ${url}`, { cause: error });
        }
        throw error;
    } finally {
        await manager.destroy();
    }
}
