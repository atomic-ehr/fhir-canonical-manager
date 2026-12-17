import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isFcmError } from "../../../src/errors";
import { ensureDir, fileExists } from "../../../src/fs";

describe("File System Utilities", () => {
    let tempDir: string;

    beforeEach(async () => {
        // Create a temporary directory for testing
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "fs-test-"));
    });

    afterEach(async () => {
        // Clean up temporary directory
        try {
            await fs.rm(tempDir, { recursive: true, force: true });
        } catch {
            // Ignore cleanup errors
        }
    });

    describe("fileExists", () => {
        test("should return true for existing file", async () => {
            const filePath = path.join(tempDir, "test.txt");
            await fs.writeFile(filePath, "test content");

            const exists = await fileExists(filePath);
            expect(exists).toBe(true);
        });

        test("should return false for non-existing file", async () => {
            const filePath = path.join(tempDir, "non-existent.txt");

            const exists = await fileExists(filePath);
            expect(exists).toBe(false);
        });

        test("should return true for existing directory", async () => {
            const dirPath = path.join(tempDir, "test-dir");
            await fs.mkdir(dirPath);

            const exists = await fileExists(dirPath);
            expect(exists).toBe(true);
        });

        // Only "not there" is absence: a folder that cannot be read is an error. Root reads
        // everything, and Windows has no such modes — there the case cannot be made.
        const cannotDenyAccess = process.platform === "win32" || process.getuid?.() === 0;
        test.skipIf(cannotDenyAccess)("a path that cannot be checked is an error, not absent", async () => {
            const locked = path.join(tempDir, "locked");
            await fs.mkdir(locked);
            await fs.chmod(locked, 0o000);
            try {
                const error = await fileExists(path.join(locked, "inside.txt")).catch((e: unknown) => e);
                expect(isFcmError(error, "IO_FAILED")).toBe(true);
            } finally {
                await fs.chmod(locked, 0o755);
            }
        });

        test("a part of the path that is a file is absence, not an error", async () => {
            const filePath = path.join(tempDir, "plain.txt");
            await fs.writeFile(filePath, "x");
            expect(await fileExists(path.join(filePath, "inside.txt"))).toBe(false);
        });
    });

    describe("ensureDir", () => {
        test("should create a new directory", async () => {
            const dirPath = path.join(tempDir, "new-dir");

            await ensureDir(dirPath);

            const stats = await fs.stat(dirPath);
            expect(stats.isDirectory()).toBe(true);
        });

        test("should create nested directories", async () => {
            const dirPath = path.join(tempDir, "level1", "level2", "level3");

            await ensureDir(dirPath);

            const stats = await fs.stat(dirPath);
            expect(stats.isDirectory()).toBe(true);
        });

        test("should not throw if directory already exists", async () => {
            const dirPath = path.join(tempDir, "existing-dir");
            await fs.mkdir(dirPath);

            // Should not throw
            await ensureDir(dirPath);

            const stats = await fs.stat(dirPath);
            expect(stats.isDirectory()).toBe(true);
        });

        test("a file where the folder should be is an error, not ignored", async () => {
            const filePath = path.join(tempDir, "file.txt");
            await fs.writeFile(filePath, "content");

            const error = await ensureDir(filePath).catch((e: unknown) => e);
            expect(isFcmError(error, "IO_FAILED")).toBe(true);

            const stats = await fs.stat(filePath);
            expect(stats.isFile()).toBe(true);
        });
    });
});
