/**
 * A package named by something that moves — an address (`https://…`), a tag of the registry
 * (`name`, `name@latest`) — is asked once: what the address served is kept as an archive,
 * what the tag pointed at is a version. Both are written down beside the cache records
 * (`moving/`), so a later manager over the same working directory builds the same list
 * without the network. Asked again only when the package is named again (`addPackages`) or
 * the cache is flushed.
 */

import { createHash, randomUUID } from "node:crypto";
import * as afs from "node:fs/promises";
import * as Path from "node:path";
import { addressWithoutCredentials, MOVING_DIR, registryUrl, saidWithoutCredentials } from "./cache.js";
import { FcmError, isMissingFile } from "./errors.js";
import { PACKAGE_VERSION } from "./manager/package-spec.js";

// What a file holds becomes the name of a file and a version given to the installer: it is
// a digest and a version, or the file is not what the manager wrote.
const DIGEST = /^[a-f0-9]{64}$/;

const digestOf = (text: string): string => createHash("sha256").update(text).digest("hex");

// One answer is one file, named by what was asked: two managers over the same directory that
// ask different names write different files, and neither reads the file to add to it. The
// name is a digest — an address may hold a token.
const addressFile = (workingDir: string, address: string): string =>
    Path.join(workingDir, MOVING_DIR, `address-${digestOf(address)}.json`);

/** A tag as it is written down: the same name under another registry is another tag. */
const tagNamed = (registry: string, name: string, tag: string): string =>
    `${addressWithoutCredentials(registryUrl(registry))} ${name}@${tag}`;
const tagFile = (workingDir: string, registry: string, name: string, tag: string): string =>
    Path.join(workingDir, MOVING_DIR, `tag-${digestOf(tagNamed(registry, name, tag))}.json`);

// The answer of a file; nothing when there is no file. A file that is there and is not what
// the manager writes is a failure (CACHE_FAILED): `flushCache()` removes it.
const answerOf = async (file: string, field: string, shape: RegExp): Promise<string | undefined> => {
    let text: string;
    try {
        text = await afs.readFile(file, "utf8");
    } catch (error) {
        if (isMissingFile(error)) return undefined;
        throw new FcmError("CACHE_FAILED", `Cannot read ${file}`, { cause: error });
    }
    let data: Record<string, unknown> | null;
    try {
        data = JSON.parse(text);
    } catch (error) {
        throw new FcmError("CACHE_FAILED", `${file} is not JSON`, { cause: error });
    }
    const answer = typeof data === "object" && data !== null ? data[field] : undefined;
    if (typeof answer !== "string" || !shape.test(answer)) {
        throw new FcmError("CACHE_FAILED", `${file} is not what the manager writes: no ${field}`);
    }
    return answer;
};

// Written whole: a temp file, renamed.
const writeAnswer = async (file: string, answer: Record<string, string>): Promise<void> => {
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
        await afs.mkdir(Path.dirname(file), { recursive: true });
        await afs.writeFile(temp, JSON.stringify(answer, null, 2));
        await afs.rename(temp, file);
    } catch (error) {
        throw new FcmError("CACHE_FAILED", `Cannot write ${file}`, { cause: error });
    }
};

/** The digest of the bytes an address served when it was asked in this working directory. */
export const archiveOfAddress = (workingDir: string, address: string): Promise<string | undefined> =>
    answerOf(addressFile(workingDir, address), "archive", DIGEST);

/** Writes down what an address served: the digest of the bytes kept. */
export const noteAddress = (workingDir: string, address: string, archive: string): Promise<void> =>
    writeAnswer(addressFile(workingDir, address), { archive });

/** The version a tag pointed at when it was asked in this working directory. */
export const versionOfTagNoted = (
    workingDir: string,
    registry: string,
    name: string,
    tag: string,
): Promise<string | undefined> => answerOf(tagFile(workingDir, registry, name, tag), "version", PACKAGE_VERSION);

/** Writes down the version a tag pointed at. */
export const noteTag = (
    workingDir: string,
    registry: string,
    name: string,
    tag: string,
    version: string,
): Promise<void> =>
    writeAnswer(tagFile(workingDir, registry, name, tag), { tag: tagNamed(registry, name, tag), version });

// A user name and a password are written into an address percent-encoded. They are decoded
// the way a fetch decodes them: a `%` that is not followed by two hex digits is a `%`
// (decodeURIComponent throws on it).
const percentDecoded = (text: string): Buffer =>
    Buffer.from(
        text.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))),
        "latin1",
    );

// A user name and a password in an address are sent as a header: the address asked has none
// (a fetch of Node refuses one that has).
const requestOf = (address: URL): { href: string; headers: Record<string, string> } => {
    const url = new URL(address);
    const headers: Record<string, string> = {};
    if (url.username || url.password) {
        const who = Buffer.concat([percentDecoded(url.username), Buffer.from(":"), percentDecoded(url.password)]);
        headers.Authorization = `Basic ${who.toString("base64")}`;
        url.username = "";
        url.password = "";
    }
    return { href: url.href, headers };
};

// The failures name the address without who asks: no user, password, query or fragment —
// and so does their cause, which is what the failure below said, not its error.
const asked = async (address: URL, accept: string, what: string): Promise<Response> => {
    const { href, headers } = requestOf(address);
    let response: Response;
    try {
        response = await fetch(href, { headers: { ...headers, Accept: accept } });
    } catch (error) {
        throw new FcmError("INSTALL_FAILED", `Cannot ask ${what}`, { cause: saidWithoutCredentials(error) });
    }
    if (!response.ok) throw new FcmError("INSTALL_FAILED", `Cannot ask ${what}: HTTP ${response.status}`);
    return response;
};

const urlOfAddress = (address: string): URL => {
    try {
        return new URL(address);
    } catch {
        // No cause: the error of URL holds what it was given (`input`), the user and the
        // password with it.
        throw new FcmError("INVALID_PACKAGE_REF", "A package is named by an address that is not a url");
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
        throw new FcmError("INSTALL_FAILED", `Cannot read what ${what} serves`, {
            cause: saidWithoutCredentials(error),
        });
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
        throw new FcmError("INSTALL_FAILED", `Cannot read the answer of ${what}`, {
            cause: saidWithoutCredentials(error),
        });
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
