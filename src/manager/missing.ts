// ResolveMissing: a package of the catalog installed for a url that is not there.

import * as afs from "node:fs/promises";
import * as Path from "node:path";
import { FETCHED_DIR } from "../cache.js";
import { ensureDir } from "../fs/index.js";
import { dependencyClosure, rankCandidates } from "../pick.js";
import type { PackageId } from "../types/index.js";
import type { LookupOptions } from "./answers.js";
import { lookupEntry, packagesHeld } from "./answers.js";
import { messageOf, packageJsonOfTgz, placeArchive } from "./archives.js";
import { putBack, standing } from "./lifecycle.js";
import { isSpecificationPackage } from "./package-spec.js";
import { addTgzPackageNow } from "./packages.js";
import { exclusive } from "./queue.js";
import type { ManagerState } from "./state.js";

/** A diagnostics sink plus the backing entries array exposed via `report()`. */
type CatalogEntry = { name: string; version: string; fhirVersion?: string; url?: string };

const majorMinor = (v: string): string => v.split(".").slice(0, 2).join(".");

const failedFetch = (
    state: ManagerState,
    url: string,
    pkg: { name: string; version: string } | undefined,
    reason: string,
): void => {
    state.fetchedEntries.push({ kind: "fetch-failed", url, ...(pkg ? { package: pkg } : {}), reason });
};

// resolveMissing: the catalog names packages that hold the url. A candidate is checked
// (name, version, FHIR version of its package.json) before it is installed, installed, and
// kept only when the question — with all its filters — is then answered; otherwise the
// install is undone. Each download costs one of maxInstalls, reserved before it starts.
const missingKeyOf = (canonicalUrl: string, options?: LookupOptions): string =>
    JSON.stringify([
        canonicalUrl,
        options?.version ?? "",
        options?.package ?? "",
        options?.sourceContext?.package
            ? `${options.sourceContext.package.name}#${options.sourceContext.package.version}`
            : "",
    ]);

export const installMissingOnce = (
    state: ManagerState,
    canonicalUrl: string,
    options?: LookupOptions,
): Promise<boolean> => {
    const rm = state.config.resolveMissing;
    if (!rm || !/^https?:\/\//.test(canonicalUrl)) return Promise.resolve(false);
    const key = missingKeyOf(canonicalUrl, options);
    if (state.missingKeys.has(key)) return Promise.resolve(false);
    // Installs run one at a time; the same question asked twice at once finds, after
    // waiting, what the first one installed, and asks nothing.
    return exclusive(state, async () => {
        if (await lookupEntry(state, canonicalUrl, options)) return true;
        if (state.missingKeys.has(key)) return false;
        return installMissing(state, canonicalUrl, options, key);
    });
};

const installMissing = async (
    state: ManagerState,
    canonicalUrl: string,
    options: LookupOptions | undefined,
    key: string,
): Promise<boolean> => {
    const rm = state.config.resolveMissing;
    if (!rm || state.installsLeft <= 0) return false;
    const doFetch = rm.fetch ?? globalThis.fetch;
    const catalog = rm.catalog.replace(/\/+$/, "");
    let body: unknown;
    try {
        const res = await doFetch(`${catalog}/catalog?canonical=${encodeURIComponent(canonicalUrl)}`, {
            headers: { Accept: "application/json" },
        });
        // A catalog that does not answer is not an answer: nothing is remembered.
        if (!res.ok) {
            failedFetch(state, canonicalUrl, undefined, `catalog: HTTP ${res.status}`);
            return false;
        }
        body = await res.json();
    } catch (error) {
        failedFetch(state, canonicalUrl, undefined, `catalog: ${messageOf(error)}`);
        return false;
    }
    if (!Array.isArray(body)) {
        failedFetch(state, canonicalUrl, undefined, "catalog: the answer is not a list");
        return false;
    }
    const fhir = majorMinor(rm.fhirVersion);
    const candidates = (body as CatalogEntry[]).filter(
        (e) =>
            typeof e?.name === "string" &&
            typeof e?.version === "string" &&
            typeof e?.fhirVersion === "string" &&
            // The specification is never fetched for one url: a run states its core.
            (rm.allowCore === true || !isSpecificationPackage(e.name)) &&
            majorMinor(e.fhirVersion) === fhir &&
            (!options?.package || e.name === options.package),
    );
    const context = options?.sourceContext?.package;
    // The packages the package of the reference depends on come first, nearest first, in
    // the version it names (pick.ts); then the version asked for, then the newest.
    const closure = context ? dependencyClosure(context, packagesHeld(state)).edges : [];
    const ranked = rankCandidates(candidates, closure, options?.version);

    const dir = Path.join(state.workingDir, FETCHED_DIR);
    // An absence is remembered only when every candidate was looked at and none failed:
    // a download that failed, or a budget that ran out, says nothing about the url.
    let failed = false;
    for (const candidate of ranked) {
        if (state.installsLeft <= 0) {
            failedFetch(state, canonicalUrl, undefined, "maxInstalls reached");
            return false;
        }
        // The index holds one version of a package: a version of a package that is already
        // there is never installed over it (that would take away what an earlier answer
        // gave). Asking for another version of such a package is a miss.
        if (state.cache.packages[candidate.name]) continue;
        state.installsLeft -= 1;
        const tgzUrl = candidate.url ?? `${catalog}/${candidate.name}/${candidate.version}`;
        let bytes: Uint8Array;
        const candidateId = { name: candidate.name, version: candidate.version };
        try {
            const res = await doFetch(tgzUrl);
            if (!res.ok) {
                failed = true;
                failedFetch(state, canonicalUrl, candidateId, `${tgzUrl}: HTTP ${res.status}`);
                continue;
            }
            bytes = new Uint8Array(await res.arrayBuffer());
        } catch (error) {
            failed = true;
            failedFetch(state, canonicalUrl, candidateId, `${tgzUrl}: ${messageOf(error)}`);
            continue;
        }
        const pkg = packageJsonOfTgz(bytes);
        if (!pkg) {
            // Not a package that can be read (a broken gzip, no package.json): the download
            // failed, it says nothing about whether the definition exists.
            failed = true;
            failedFetch(state, canonicalUrl, candidateId, `${tgzUrl}: not a readable package archive`);
            continue;
        }
        const fhirVersions = Array.isArray(pkg?.fhirVersions) ? (pkg.fhirVersions as unknown[]) : [];
        if (
            pkg?.name !== candidate.name ||
            pkg?.version !== candidate.version ||
            !fhirVersions.some((v) => typeof v === "string" && majorMinor(v) === fhir)
        ) {
            continue;
        }
        await ensureDir(dir);
        // The file is named by its content: what is installed is exactly the bytes checked
        // above. A file of an earlier run under the same name holds the same bytes; one with
        // other bytes has another name and is never read or overwritten.
        // Only what this attempt adds is taken back: a file, a spec or a meta that was
        // there before stays.
        const { archivePath, fileBefore } = await placeArchive(dir, candidate, bytes);
        const before = standing(state);
        const undo = async (): Promise<void> => {
            putBack(state, before);
            if (!fileBefore) await afs.rm(archivePath, { force: true });
        };
        let id: PackageId;
        try {
            id = await addTgzPackageNow(state, { archivePath });
        } catch (error) {
            failed = true;
            failedFetch(state, canonicalUrl, candidateId, `install: ${messageOf(error)}`);
            await undo();
            continue;
        }
        if (await lookupEntry(state, canonicalUrl, options)) {
            state.fetchedEntries.push({ kind: "fetched", url: canonicalUrl, package: id, from: "catalog" });
            return true;
        }
        await undo();
    }
    if (!failed) state.missingKeys.add(key);
    return false;
};
