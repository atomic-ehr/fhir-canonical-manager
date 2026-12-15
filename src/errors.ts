/**
 * Errors of the canonical manager carry a stable `code`, so a caller tells "not found" from
 * a real failure without reading the message. The messages are kept as they were.
 */

export type FcmErrorCode =
    /** No resource with this canonical url is in the index. */
    | "NOT_FOUND"
    /** The url is in the index, but no entry matches the given version / package. */
    | "NO_MATCH"
    /** A method was called before `init()`. */
    | "NOT_INITIALIZED"
    /** `read()` got a reference id the index does not know. */
    | "INVALID_REFERENCE"
    /** A resource file of the index could not be read or parsed. */
    | "READ_FAILED"
    /** A package named by the caller or by the cache is not installed. */
    | "PACKAGE_NOT_FOUND"
    /** The configuration contradicts itself. */
    | "INVALID_CONFIG"
    /** Neither bun nor npm is available, and `Config.packageManager` is not set. */
    | "NO_PACKAGE_MANAGER"
    /** The manager does not do this (a manager in memory installs nothing). */
    | "NOT_SUPPORTED"
    /** A package could not be installed: the archive or folder is missing, holds no FHIR
     * resources, or the package manager failed (`cause` holds the original error). */
    | "INSTALL_FAILED"
    /** A package reference is not `name@version` (or a path). */
    | "INVALID_PACKAGE_REF";

export class FcmError extends Error {
    readonly code: FcmErrorCode;
    constructor(code: FcmErrorCode, message: string, options?: { cause?: unknown }) {
        super(message, options);
        this.name = "FcmError";
        this.code = code;
    }
}

/** True when `error` is an FcmError, and — when `code` is given — has that code. */
export const isFcmError = (error: unknown, code?: FcmErrorCode): error is FcmError =>
    error instanceof FcmError && (code === undefined || error.code === code);

/** True for the two ways of "there is no such definition": NOT_FOUND and NO_MATCH. */
export const isNotFound = (error: unknown): boolean => isFcmError(error, "NOT_FOUND") || isFcmError(error, "NO_MATCH");
