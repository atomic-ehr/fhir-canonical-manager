/**
 * A package named by something that moves — an address (`https://…`), a tag of the registry
 * (`name`, `name@latest`) — is asked once: what the address served is kept as an archive,
 * what the tag pointed at is a version. Both are written down beside the cache records
 * (`moving.json`), so a later manager over the same working directory builds the same list
 * without the network. Asked again only when the package is named again (`addPackages`) or
 * the cache is flushed.
 */

import { createHash, randomUUID } from "node:crypto";
import * as afs from "node:fs/promises";
import * as Path from "node:path";
import { addressWithoutCredentials, bare, MOVING_FILE, registryUrl } from "./cache.js";
import { FcmError, isMissingFile } from "./errors.js";
import { PACKAGE_VERSION } from "./manager/package-spec.js";

/** What was asked before: the digest of the bytes of an address (by the digest of the address
 *  — an address may hold a token), the version of a tag (by registry, name and tag). */
export type Moving = { addresses: Record<string, string>; tags: Record<string, string> };

// What the file holds becomes the name of a file and a version given to the installer: it is
// a digest and a version, or the file is not what the manager wrote.
const DIGEST = /^[a-f0-9]{64}$/;
const isRecordOf = (value: unknown, shape: RegExp): value is Record<string, string> =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === "string" && shape.test(v));

/** What is written down in this working directory; nothing when there is no file. A file that
 *  is there and is not what the manager writes is a failure (CACHE_FAILED): `flushCache()`
 *  removes it. */
export const readMoving = async (workingDir: string): Promise<Moving> => {
    const file = Path.join(workingDir, MOVING_FILE);
    let text: string;
    try {
        text = await afs.readFile(file, "utf8");
    } catch (error) {
        if (isMissingFile(error)) return { addresses: bare(), tags: bare() };
        throw new FcmError("CACHE_FAILED", `Cannot read ${file}`, { cause: error });
    }
    let data: { addresses?: unknown; tags?: unknown } | null;
    try {
        data = JSON.parse(text);
    } catch (error) {
        throw new FcmError("CACHE_FAILED", `${file} is not JSON`, { cause: error });
    }
    const { addresses, tags } = data ?? {};
    if (!isRecordOf(addresses, DIGEST) || !isRecordOf(tags, PACKAGE_VERSION)) {
        throw new FcmError("CACHE_FAILED", `${file} is not what the manager writes: digests and versions`);
    }
    return { addresses: bare(addresses), tags: bare(tags) };
};

/** Writes one answer down: the file is read, changed and put back whole (a temp file, renamed). */
export const noteMoving = async (workingDir: string, note: (moving: Moving) => void): Promise<void> => {
    const moving = await readMoving(workingDir);
    note(moving);
    const file = Path.join(workingDir, MOVING_FILE);
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
        await afs.mkdir(workingDir, { recursive: true });
        await afs.writeFile(temp, JSON.stringify(moving, null, 2));
        await afs.rename(temp, file);
    } catch (error) {
        throw new FcmError("CACHE_FAILED", `Cannot write ${file}`, { cause: error });
    }
};

// A user name and a password in an address are sent as a header: the address asked has none
// (a fetch of Node refuses one that has).
const requestOf = (address: URL): { href: string; headers: Record<string, string> } => {
    const url = new URL(address);
    const headers: Record<string, string> = {};
    if (url.username || url.password) {
        const who = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
        headers.Authorization = `Basic ${Buffer.from(who).toString("base64")}`;
        url.username = "";
        url.password = "";
    }
    return { href: url.href, headers };
};

// The failures name the address without who asks: no user, password, query or fragment.
const asked = async (address: URL, accept: string, what: string): Promise<Response> => {
    const { href, headers } = requestOf(address);
    let response: Response;
    try {
        response = await fetch(href, { headers: { ...headers, Accept: accept } });
    } catch (error) {
        throw new FcmError("INSTALL_FAILED", `Cannot ask ${what}`, { cause: error });
    }
    if (!response.ok) throw new FcmError("INSTALL_FAILED", `Cannot ask ${what}: HTTP ${response.status}`);
    return response;
};

const urlOfAddress = (address: string): URL => {
    try {
        return new URL(address);
    } catch (error) {
        throw new FcmError("INVALID_PACKAGE_REF", "A package is named by an address that is not a url", {
            cause: error,
        });
    }
};

/** An address as a message names it: without who asks. */
export const namedAddress = (address: string): string => addressWithoutCredentials(urlOfAddress(address));

/** The bytes an address serves now. */
export const bytesOfAddress = async (address: string): Promise<Uint8Array> => {
    const url = urlOfAddress(address);
    const what = addressWithoutCredentials(url);
    const response = await asked(url, "*/*", what);
    try {
        return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
        throw new FcmError("INSTALL_FAILED", `Cannot read what ${what} serves`, { cause: error });
    }
};

/** The version a tag of the registry points at now (`dist-tags` of the package). */
export const versionOfTag = async (registry: string, name: string, tag: string): Promise<string> => {
    const url = registryUrl(registry);
    // A scoped name is one segment of the path: @scope%2fname.
    url.pathname = `${url.pathname.replace(/\/*$/, "")}/${name.replace("/", "%2f")}`;
    const what = `${addressWithoutCredentials(url)} for ${name}@${tag}`;
    const response = await asked(url, "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8", what);
    let body: { "dist-tags"?: unknown } | null;
    try {
        body = (await response.json()) as typeof body;
    } catch (error) {
        throw new FcmError("INSTALL_FAILED", `Cannot read the answer of ${what}`, { cause: error });
    }
    const tags = body?.["dist-tags"];
    const version =
        typeof tags === "object" && tags !== null && Object.hasOwn(tags, tag)
            ? (tags as Record<string, unknown>)[tag]
            : undefined;
    // A version begins with a digit (tagOf): anything else the registry does not have as a
    // tag is not a package the installer could be given.
    if (typeof version !== "string" || !PACKAGE_VERSION.test(version)) {
        throw new FcmError("INSTALL_FAILED", `The registry has no tag "${tag}" of the package ${name} (${what})`);
    }
    return version;
};

/** The key an address is written down under: its digest — an address may hold a token. */
export const addressKey = (address: string): string => createHash("sha256").update(address).digest("hex");

/** The key a tag is written down under: the same name under another registry is another tag. */
export const tagKey = (registry: string, name: string, tag: string): string =>
    `${addressWithoutCredentials(registryUrl(registry))} ${name}@${tag}`;
