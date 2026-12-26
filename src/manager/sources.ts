// What the installer is given: archives, addresses and tags that are asked once.

import { createHash } from "node:crypto";
import * as afs from "node:fs/promises";
import * as Path from "node:path";
import { ARCHIVES_DIR } from "../cache.js";
import { FcmError, isMissingFile } from "../errors.js";
import {
    archiveOfAddress,
    bytesOfAddress,
    namedAddress,
    noteAddress,
    noteTag,
    versionOfTag,
    versionOfTagNoted,
} from "../moving.js";
import { keepArchive, packageOfBytes, packageOfTgz } from "./archives.js";
import { isAddressSpec, isPathSpec, tagOf } from "./package-spec.js";
import type { ManagerState } from "./state.js";

// What is installed for a package as it is named: for an archive, the copy kept when it
// was added — and only while it is those bytes still. A copy that is gone (the working
// directory was emptied) is taken again from the path while the file there is the same
// bytes; other bytes there are another archive, and that one has to be added. A package
// named by an address is the copy kept of what the address served — the address is not
// asked here; one named by a tag is the version the tag pointed at.
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const readOrMissing = (file: string): Promise<Uint8Array | undefined> =>
    afs.readFile(file).catch((error: unknown) => {
        if (isMissingFile(error)) return undefined;
        throw new FcmError("IO_FAILED", `Cannot read ${file}`, { cause: error });
    });

// The copy is named to the installer by its path from the folder it installs into: that
// path is the same whatever the working directory is called (a space in it, say).
const fromInstallFolder = (npmPackagePath: string, kept: string): string =>
    Path.relative(npmPackagePath, kept).split(Path.sep).join("/");

// The tag a package is named by, and how the manager names that tag. A path and an address
// are not names of the registry.
const tagIn = (spec: string): { name: string; tag: string; named: string } | undefined => {
    const tag = isPathSpec(spec) || isAddressSpec(spec) ? undefined : tagOf(spec);
    return tag && { ...tag, named: `${tag.name}@${tag.tag}` };
};

export const sourceOf = async (state: ManagerState, spec: string, npmPackagePath: string): Promise<string> => {
    const tag = tagIn(spec);
    const version = tag && state.tags.get(tag.named);
    if (tag && version !== undefined) return `${tag.name}@${version}`;
    const archive = state.archives.get(spec);
    if (!archive) return spec;
    const kept = await readOrMissing(archive.kept);
    if (kept && sha256(kept) === archive.hash) return fromInstallFolder(npmPackagePath, archive.kept);
    if (isAddressSpec(spec)) {
        throw new FcmError(
            "INSTALL_FAILED",
            `The copy kept of what ${namedAddress(spec)} served is ${kept ? "changed" : "missing"} (${archive.kept}): add the package again`,
        );
    }
    const live = await readOrMissing(spec);
    if (live && sha256(live) === archive.hash) {
        return fromInstallFolder(npmPackagePath, await keepArchive(state.workingDir, live, archive.hash));
    }
    throw new FcmError(
        "INSTALL_FAILED",
        `The copy kept of the archive ${spec} is ${kept ? "changed" : "missing"} (${archive.kept}) and the file at the path is not those bytes: add the archive again`,
    );
};

export const installSources = (state: ManagerState, npmPackagePath: string): Promise<string[]> =>
    Promise.all(state.packageSpecs.map((spec) => sourceOf(state, spec, npmPackagePath)));

// A path to an archive in the list of packages (Config.packages, addPackages) is an archive
// added: named by its manifest, its bytes kept and part of the cache key. A folder, or a
// path with nothing at it, is left to the installer. One named `again` (addPackages) is
// read again: replaced under its path, it is another package set.
export const adoptListedArchives = async (state: ManagerState, again?: ReadonlySet<string>): Promise<void> => {
    for (const spec of state.packageSpecs) {
        if (!isPathSpec(spec)) continue;
        const known = state.archives.has(spec);
        if (known && !again?.has(spec)) continue;
        const stat = known
            ? undefined
            : await afs.stat(spec).catch((error: unknown) => {
                  if (isMissingFile(error)) return undefined;
                  throw new FcmError("IO_FAILED", `Cannot read ${spec}`, { cause: error });
              });
        // An archive already added and named again has to be there to be read.
        if (!known && !stat?.isFile()) continue;
        const { id, hash, bytes } = await packageOfTgz(spec);
        state.pathPackageMeta.set(spec, id);
        state.archives.set(spec, { hash, kept: await keepArchive(state.workingDir, bytes, hash) });
    }
};

// The dependencies of the local packages that are installed, as the installer is given them.
const dependenciesInstalled = (state: ManagerState): string[] =>
    state.config.skipLocalDependencyInstall === true
        ? []
        : Array.from(state.localPackages.values()).flatMap((entry) =>
              (entry.config.dependencies ?? []).map((dependency) => dependency.trim()),
          );

// A name that moves — an address, a tag of the registry — is asked once: what it was then
// is what the cache key names and what is installed, and it is written down in the working
// directory when the index over it is in place (noteWhatMoved), so a later manager builds
// the same list without asking. One named `again` (addPackages, addLocalPackage) is asked
// again. A name of the registry that is not a package reference is an error here, before
// a folder is made for the list.
export const settleMoving = async (state: ManagerState, again?: ReadonlySet<string>): Promise<void> => {
    // dropCache: nothing kept on disk is loaded.
    const noted = <T>(read: () => Promise<T | undefined>): Promise<T | undefined> =>
        state.config.dropCache === true ? Promise.resolve(undefined) : read();
    const named = new Set([...state.packageSpecs, ...dependenciesInstalled(state)]);
    const tagsNamed = new Map<string, { name: string; tag: string; anew: boolean }>();
    for (const spec of named) {
        const tag = tagIn(spec);
        if (!tag) continue;
        const anew = again?.has(spec) === true || tagsNamed.get(tag.named)?.anew === true;
        tagsNamed.set(tag.named, { name: tag.name, tag: tag.tag, anew });
    }
    // What is not named any more (a local package added again with other dependencies) is
    // not part of the key: the same list is the same record, whatever was named before.
    for (const tag of state.tags.keys()) {
        if (!tagsNamed.has(tag)) state.tags.delete(tag);
    }
    for (const spec of Array.from(state.archives.keys()).filter(isAddressSpec)) {
        if (named.has(spec)) continue;
        state.archives.delete(spec);
        state.pathPackageMeta.delete(spec);
    }
    for (const spec of named) {
        if (!isAddressSpec(spec)) continue;
        const anew = again?.has(spec) === true;
        if (state.archives.has(spec) && !anew) continue;
        const before = anew ? undefined : await noted(() => archiveOfAddress(state.workingDir, spec));
        if (before !== undefined) {
            const kept = Path.resolve(state.workingDir, ARCHIVES_DIR, `${before}.tgz`);
            const bytes = await readOrMissing(kept);
            // Only while the copy is there and is those bytes; else the address is asked.
            if (bytes && sha256(bytes) === before) {
                state.pathPackageMeta.set(spec, packageOfBytes(bytes, kept).id);
                state.archives.set(spec, { hash: before, kept });
                continue;
            }
        }
        const bytes = await bytesOfAddress(spec);
        const { id, hash } = packageOfBytes(bytes, namedAddress(spec));
        state.pathPackageMeta.set(spec, id);
        state.archives.set(spec, { hash, kept: await keepArchive(state.workingDir, bytes, hash) });
        state.unwritten.add(spec);
    }
    // A tag is one, however many times and however it is named (`name`, `name@latest`):
    // named again in one place, it is another version in every place.
    for (const [tagNamed, { name, tag, anew }] of tagsNamed) {
        if (state.tags.has(tagNamed) && !anew) continue;
        const before = anew
            ? undefined
            : await noted(() => versionOfTagNoted(state.workingDir, state.registry, name, tag));
        if (before === undefined) state.unwritten.add(tagNamed);
        state.tags.set(tagNamed, before ?? (await versionOfTag(state.registry, name, tag)));
    }
};

// Only what this change asked, and only after the index over it is in place: a build that
// failed writes nothing down, and what another manager over this directory asked since is
// not written over by what this one has had all along. An answer is a file of its own.
export const noteWhatMoved = async (state: ManagerState): Promise<void> => {
    for (const asked of state.unwritten) {
        const archive = state.archives.get(asked);
        const version = state.tags.get(asked);
        if (archive) await noteAddress(state.workingDir, asked, archive.hash);
        const tag = version === undefined ? undefined : tagIn(asked);
        if (tag && version !== undefined) await noteTag(state.workingDir, state.registry, tag.name, tag.tag, version);
        state.unwritten.delete(asked);
    }
};
