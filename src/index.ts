/**
 * FHIR Canonical Manager - Modular Implementation
 * A package manager for FHIR resources with canonical URL resolution
 */

// A chain of managers asked in order, and a resolver of your own to put in it
export { chainManagers, createResolver, type ResolverFunctions } from "./chain.js";
// The cache a manager keeps in (`Config.cache`): the cache of @atomic-ehr/core, given here so
// that an application makes one without naming that package (docs/cache.md)
export {
    SEARCH_PARAMETERS_KEPT,
    XVER_DEFINITIONS_KEPT,
    XVER_TABLES_KEPT,
    XVER_TARGET_TYPES_KEPT,
} from "./constants.js";
// Errors with a stable code (NOT_FOUND, NO_MATCH, …)
export { FcmError, type FcmErrorCode, isFcmError, isNotFound } from "./errors.js";
export { type Cache, createCache } from "./kept.js";
// Re-export main CanonicalManager factory (CanonicalManager is a backward-compatible alias)
export { createCanonicalManager, createCanonicalManager as CanonicalManager } from "./manager/canonical.js";
// A manager over resources held in memory (tests, callers that have the resources already)
export {
    createMemoryManager,
    MEMORY_PACKAGE,
    type MemoryManagerConfig,
    type MemoryPackage,
    type MemoryResources,
    withMemoryResources,
} from "./memory.js";
// Composable patches are exposed via the "@atomic-ehr/fhir-canonical-manager/patch" subpath (src/patches.ts).
export type { ReferenceManager as ReferenceManagerType } from "./reference.js";
// Re-export reference management (ReferenceManager is a backward-compatible alias)
export { createReferenceManager, createReferenceManager as ReferenceManager } from "./reference.js";
// The manager as a step of system() of @atomic-ehr/core
export { closeCanonicals, provideCanonicals } from "./system.js";
// Re-export CanonicalManager type interface with T prefix
export type { CanonicalManager as TCanonicalManager } from "./types/core.js";
// Re-export all public types
export * from "./types/index.js";
// Cross-version extensions built from the path tables of hl7.fhir.xver-extensions
export {
    createXverResolver,
    DEFAULT_XVER_TABLE_FILE,
    DEFAULT_XVER_TYPES,
    DEFAULT_XVER_URL,
    type XverPathEntry,
    type XverPathTable,
    type XverResolverConfig,
    type XverTargetType,
    type XverTypeMapping,
    xverTargetTypesOf,
} from "./xver.js";
