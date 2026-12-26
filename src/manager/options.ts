// The options of a manager that are checked when it is made.

import { FcmError } from "../errors.js";
import { detectPackageManager, PACKAGE_MANAGERS } from "../package.js";
import type { Config, PackageIndexMode, PackageManager, Patches } from "../types/index.js";

/** What a manager does with the `.index.json` a package ships when `Config.packageIndex` is left out. */
export const DEFAULT_PACKAGE_INDEX: PackageIndexMode = "use";

const PACKAGE_INDEX_MODES: ReadonlySet<string> = new Set<PackageIndexMode>(["use", "recover", "regenerate"]);

/** Options a manager had and has no more, each with what is given instead of it. */
const REMOVED_OPTIONS: Record<string, string> = {
    preprocessPackage: "give `patches` — `packageJson` and `fhirResource` handlers",
    ignorePackageIndex: 'give `packageIndex` — "regenerate" where it was true, "use" where it was false',
};

/** INVALID_CONFIG for an option that was removed: it is not dropped without a word. */
export const refuseRemovedOptions = (config: Config): void => {
    for (const [option, instead] of Object.entries(REMOVED_OPTIONS)) {
        if ((config as unknown as Record<string, unknown>)[option] !== undefined) {
            throw new FcmError("INVALID_CONFIG", `Config.${option} was removed: ${instead}`);
        }
    }
};

/** `Config.packageIndex` as it is used, or INVALID_CONFIG: a misspelt mode is not the default. */
export const checkedPackageIndex = (given: PackageIndexMode | undefined): PackageIndexMode => {
    const mode = given === undefined ? DEFAULT_PACKAGE_INDEX : given;
    if (!PACKAGE_INDEX_MODES.has(mode)) {
        throw new FcmError(
            "INVALID_CONFIG",
            `packageIndex is "use", "recover" or "regenerate", not ${JSON.stringify(mode)}`,
        );
    }
    return mode;
};

/** `Config.packageManager` as it is used — the one named, or the first that is installed —
 *  or an error: a name that is not an installer is not looked for another one instead. */
export const checkedPackageManager = (given: PackageManager | undefined): PackageManager => {
    if (given !== undefined && !PACKAGE_MANAGERS.includes(given)) {
        throw new FcmError("INVALID_CONFIG", `packageManager is "bun" or "npm", not ${JSON.stringify(given)}`);
    }
    const packageManager = given ?? detectPackageManager();
    if (!packageManager) {
        throw new FcmError(
            "NO_PACKAGE_MANAGER",
            "No package manager found. Please install bun or npm, or set Config.packageManager.",
        );
    }
    return packageManager;
};

/** `Config.patches` with every phase there: the lists as given, a phase left out is empty. */
export const patchesOf = (config: Config): Patches => ({
    packageJson: [...(config.patches?.packageJson ?? [])],
    indexEntry: [...(config.patches?.indexEntry ?? [])],
    fhirResource: [...(config.patches?.fhirResource ?? [])],
});
