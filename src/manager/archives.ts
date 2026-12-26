// An archive of a package: read, checked, kept under its hash.

import { createHash, randomUUID } from "node:crypto";
import * as afs from "node:fs/promises";
import * as Path from "node:path";
import { gunzipSync } from "node:zlib";
import { ARCHIVES_DIR } from "../cache.js";
import { FcmError, isMissingFile } from "../errors.js";
import { ensureDir } from "../fs/index.js";
import type { PackageId } from "../types/index.js";

// The package.json inside a .tgz, read without installing it; undefined when it is not a package.
const MAX_UNPACKED = 512 * 1024 * 1024;

/**
 * Where the checked bytes of a downloaded package are kept: `<name>-<version>-<digest>.tgz`,
 * the digest that of the bytes, so what is installed is exactly what was checked. A file
 * with the same bytes is used again (`fileBefore`); one with other bytes under that name is
 * neither read nor overwritten — the next free `-1`, `-2` … name is taken.
 */
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const placeArchive = async (
    dir: string,
    candidate: { name: string; version: string },
    bytes: Uint8Array,
): Promise<{ archivePath: string; fileBefore: boolean }> => {
    const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    for (let n = 0; ; n++) {
        const name = `${candidate.name}-${candidate.version}-${digest}${n ? `-${n}` : ""}.tgz`;
        const archivePath = Path.resolve(Path.join(dir, name));
        // Only "no such file" means the name is free; a file that cannot be read is an error.
        const existing = await afs.readFile(archivePath).catch((error: unknown) => {
            if (isMissingFile(error)) return undefined;
            throw new FcmError("IO_FAILED", `Cannot read ${archivePath}`, { cause: error });
        });
        if (!existing) {
            await afs.writeFile(archivePath, bytes);
            return { archivePath, fileBefore: false };
        }
        if (Buffer.from(existing).equals(Buffer.from(bytes))) return { archivePath, fileBefore: true };
    }
};

export const packageJsonOfTgz = (bytes: Uint8Array): Record<string, unknown> | undefined => {
    let tar: Uint8Array;
    try {
        tar = new Uint8Array(gunzipSync(bytes, { maxOutputLength: MAX_UNPACKED }));
    } catch {
        return undefined;
    }
    const dec = new TextDecoder();
    const field = (at: number, length: number): string => {
        const raw = tar.subarray(at, at + length);
        const end = raw.indexOf(0);
        return dec.decode(end < 0 ? raw : raw.subarray(0, end));
    };
    let offset = 0;
    let longName: string | undefined;
    while (offset + 512 <= tar.length) {
        if (tar.subarray(offset, offset + 512).every((b) => b === 0)) break;
        const sizeText = field(offset + 124, 12).trim();
        if (!/^[0-7]+$/.test(sizeText)) return undefined;
        const size = Number.parseInt(sizeText, 8);
        const start = offset + 512;
        if (!Number.isSafeInteger(size) || size < 0 || start + size > tar.length) return undefined;
        const type = String.fromCharCode(tar[offset + 156] ?? 0);
        let name = field(offset, 100);
        if (field(offset + 257, 5) === "ustar") {
            const prefix = field(offset + 345, 155);
            if (prefix) name = `${prefix}/${name}`;
        }
        if (longName !== undefined) {
            name = longName;
            longName = undefined;
        }
        const data = tar.subarray(start, start + size);
        if (type === "L") {
            longName = dec.decode(data).replace(/\0+$/, "");
        } else if ((type === "0" || type === "\0") && name === "package/package.json") {
            try {
                const json = JSON.parse(dec.decode(data));
                return json && typeof json === "object" && !Array.isArray(json) ? json : undefined;
            } catch {
                return undefined;
            }
        }
        offset = start + Math.ceil(size / 512) * 512;
    }
    return undefined;
};

// The package an archive is, and what its bytes are: read from the archive itself. Nothing is
// installed to learn it — an install into the folder of the index in place would change the
// files that index stands on.
export const packageOfTgz = async (
    archivePath: string,
): Promise<{ id: PackageId; hash: string; bytes: Uint8Array }> => {
    let bytes: Uint8Array;
    try {
        bytes = await afs.readFile(archivePath);
    } catch (error) {
        if (isMissingFile(error)) throw new FcmError("INSTALL_FAILED", `TGZ archive not found: ${archivePath}`);
        throw new FcmError("INSTALL_FAILED", `TGZ archive cannot be read: ${archivePath}`, { cause: error });
    }
    return { ...packageOfBytes(bytes, archivePath), bytes };
};

// `from` is how the error names the archive: its path, or its address without who asks.
export const packageOfBytes = (bytes: Uint8Array, from: string): { id: PackageId; hash: string } => {
    const pkg = packageJsonOfTgz(bytes);
    if (!pkg || typeof pkg.name !== "string" || typeof pkg.version !== "string") {
        throw new FcmError(
            "INSTALL_FAILED",
            `Not a package archive (no package/package.json with a name and a version): ${from}`,
        );
    }
    return {
        id: { name: pkg.name, version: pkg.version },
        hash: createHash("sha256").update(bytes).digest("hex"),
    };
};

// The bytes of an archive that was added, kept under their digest. A build installs this copy
// and never the file at the path: that file may be replaced after it was added, and what is
// installed under a cache key must be the bytes the key names.
export const keepArchive = async (workingDir: string, bytes: Uint8Array, hash: string): Promise<string> => {
    const dir = Path.resolve(workingDir, ARCHIVES_DIR);
    const kept = Path.join(dir, `${hash}.tgz`);
    await ensureDir(dir);
    const existing = await afs.readFile(kept).catch((error: unknown) => {
        if (isMissingFile(error)) return undefined;
        throw new FcmError("IO_FAILED", `Cannot read ${kept}`, { cause: error });
    });
    if (existing && createHash("sha256").update(existing).digest("hex") === hash) return kept;
    // Whole or not at all: a temp file beside it, then renamed.
    const temp = `${kept}.${process.pid}.${randomUUID()}.tmp`;
    await afs.writeFile(temp, bytes);
    await afs.rename(temp, kept);
    return kept;
};
