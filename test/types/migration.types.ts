// The "now" examples of docs/migrating-to-ctx.md, compiled by `bunx tsc --noEmit` (the tsconfig
// includes test/**): a guide whose code does not compile is worse than none. Nothing here runs.

import { type Canonicals, system } from "@atomic-ehr/core";
import {
    CanonicalManager,
    chainManagers,
    createCache,
    createMemoryManager,
    createResolver,
    FcmError,
    type IndexEntry,
    isFcmError,
    isNotFound,
    type Resource,
} from "../../src";

declare const url: string;
declare const structureDefinitions: Record<string, unknown>[];
declare const lookUp: (url: string) => Promise<{ entry: IndexEntry; resource: Resource } | undefined>;
declare const kept: Map<string, IndexEntry>;

export async function theShapeNow(): Promise<void> {
    const cache = createCache(); // the one the application shares with fhirschema
    const fcm = CanonicalManager({
        packages: ["hl7.fhir.r4.core@4.0.1", "hl7.fhir.us.core@6.1.0"],
        workingDir: ".fcm",
        cache,
    });
    await fcm.init();

    const entry = await fcm.resolveEntry(url, {
        sourceContext: { package: { name: "hl7.fhir.us.core", version: "6.1.0" } },
    });
    const resource = await fcm.read(entry);
    void resource;
    await fcm.destroy();
}

export async function theResourceHasItsOwnId(fcm: Canonicals): Promise<void> {
    const entry = await fcm.resolveEntry(url);
    const resource = (await fcm.read(entry)) as Resource;
    const nameOfTheEntry: string = entry.id; // the manager's: what `read` takes
    const fhirId: string | undefined = resource.id; // the resource's own, or none
    void nameOfTheEntry;
    void fhirId;
}

export async function aMissIsACode(fcm: Canonicals): Promise<IndexEntry | undefined> {
    try {
        return (await fcm.resolveEntry(url)) as IndexEntry;
    } catch (error) {
        if (isNotFound(error)) return undefined; // NOT_FOUND or NO_MATCH
        if (isFcmError(error) && error.code === "AMBIGUOUS") throw error; // Config.choice asked for it
        throw error;
    }
}

export function severalAnswers() {
    return CanonicalManager({
        packages: ["hl7.fhir.r4.core@4.0.1"],
        workingDir: ".fcm",
        choice: { outsideContext: "error", several: "errorIfDifferent" },
    });
}

export function aManagerOfYourOwn() {
    let revision = 0;
    const mine = createResolver({
        resolveEntry: async (canonical) => {
            const found = await lookUp(canonical);
            if (!found) throw new FcmError("NOT_FOUND", `Cannot resolve canonical URL: ${canonical}`);
            return found.entry;
        },
        read: async (entry) => {
            const found = await lookUp((entry as IndexEntry).url ?? "");
            if (!found) throw new FcmError("INVALID_REFERENCE", `Invalid reference ID: ${entry.id}`);
            return found.resource;
        },
        revision: () => revision, // grow it when your answers change
    });
    const changed = () => {
        revision += 1;
    };
    return { fcm: chainManagers(createMemoryManager(structureDefinitions), mine), changed };
}

export async function keptUnderTheRevision(fcm: ReturnType<typeof CanonicalManager>): Promise<IndexEntry> {
    const asked = fcm.revision();
    const key = `${asked}:${url}`;
    const known = kept.get(key);
    if (known) return known;
    const entry = await fcm.resolveEntry(url);
    if (fcm.revision() === asked) kept.set(key, entry); // the index did not change meanwhile
    return entry;
}

export async function underOneContext(): Promise<void> {
    const { ctx, destroy } = await system()
        .use(() => ({ cache: createCache() }))
        .use(
            async (c) => {
                const fcm = CanonicalManager({
                    packages: ["hl7.fhir.r4.core@4.0.1"],
                    workingDir: ".fcm",
                    cache: c.cache,
                });
                await fcm.init();
                return { fcm };
            },
            { destroy: ({ fcm }) => fcm.destroy() },
        )
        .start();

    const port: Canonicals = ctx.fcm; // what another library asks of it: resolveEntry, read, revision
    void port;
    await destroy();
}
