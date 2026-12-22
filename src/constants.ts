/**
 * Shared constants for FHIR Canonical Manager
 */

// Default FHIR package registry
export const DEFAULT_REGISTRY = "https://fs.get-ig.org/pkgs/";

// Where the commands of the CLI keep what the manager installs and indexes: a folder of its
// own inside the project. The manager writes into its working folder (the cache folders, a
// README.md that lists them) — the project folder itself is not that folder.
export const CLI_WORKING_DIR = ".fcm";
