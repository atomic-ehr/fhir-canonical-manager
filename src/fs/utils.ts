/**
 * File system utility functions
 */

import * as fs from "node:fs/promises";
import { FcmError, isMissingFile } from "../errors.js";

export const fileExists = async (filePath: string): Promise<boolean> => {
    try {
        await fs.access(filePath);
        return true;
    } catch (error) {
        // Only "not there" is absence; no permission or a broken disk is a failure.
        if (isMissingFile(error)) return false;
        throw new FcmError("IO_FAILED", `Cannot check ${filePath}`, { cause: error });
    }
};

export const ensureDir = async (dirPath: string): Promise<void> => {
    try {
        await fs.mkdir(dirPath, { recursive: true });
    } catch (error) {
        throw new FcmError("IO_FAILED", `Cannot create ${dirPath}`, { cause: error });
    }
};
