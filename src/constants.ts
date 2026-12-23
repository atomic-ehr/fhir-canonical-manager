/**
 * Shared constants for FHIR Canonical Manager
 */

// Default FHIR package registry
export const DEFAULT_REGISTRY = "https://fs.get-ig.org/pkgs/";

// Where the commands of the CLI keep what the manager installs and indexes: a folder of its
// own inside the project. The manager writes into its working folder (the cache folders, a
// README.md that lists them) — the project folder itself is not that folder.
export const CLI_WORKING_DIR = ".fcm";

// How much of what can be computed again is kept (docs/cache.md). Each is the size of one
// namespace of the cache — of every manager that shares that cache together; what does not
// fit is computed again when asked, the least recently used goes first.
/** Lists of search parameters, one per resource type asked (`getSearchParametersForResource`). */
export const SEARCH_PARAMETERS_KEPT = 1_000;
/** Path tables of `createXverResolver`, one per FHIR version asked. */
export const XVER_TABLES_KEPT = 100;
/** What a type name is in the target version (`XverResolverConfig.targetTypes`), one per name. */
export const XVER_TARGET_TYPES_KEPT = 10_000;
/** Definitions `createXverResolver` built, one per url. */
export const XVER_DEFINITIONS_KEPT = 10_000;
