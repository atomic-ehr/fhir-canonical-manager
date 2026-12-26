// Which entry answers a canonical url — one rule for every manager (README, "Which entry
// answers"; the HL7 guidance it follows is docs/pinning.md).
//
// A version asked for (`url|version`) is that version or nothing. Without one:
//
//   1. the package the reference is written in (`sourceContext`) answers, if it has the url;
//   2. else every package it depends on, transitively — all of them, not the nearest;
//   3. else, or when the context is not known, everything that is loaded.
//
// Among the entries of the step that answers, the most recent version of the RESOURCE wins
// (version.ts): its own `version`, or the version of its package when it has none; a resource
// with neither is the latest. Two entries of the same version are a tie — a publishing error,
// HL7 says — and the order the packages were given decides it.
//
// The rule only chooses. What to do when the url is outside the context, or when more than one
// entry could answer, is the caller's setting (`Config.choice`), applied by `settleChoice`.
import { FcmError } from "./errors.js";
import type { ChoiceConfig, IndexEntry, PackageId, ReportEntry } from "./types/index.js";
import { compareBy, schemeOf } from "./version.js";

export type PickOptions = {
    package?: string;
    version?: string;
    sourceContext?: { package?: PackageId };
};

/**
 * What a manager knows of its packages — all the rule asks of it.
 *
 * `dependenciesOf`: what that very version of a package declares (`name → version`): `{}` when
 * it declares none, `undefined` when the manager does not hold that version — the manifest of
 * another version is never an answer.
 *
 * `versionsOf`: the versions of a package the manager holds; none when it holds none.
 */
export type Packages = {
    dependenciesOf(pkg: PackageId): Record<string, string> | undefined;
    versionsOf(name: string): readonly string[];
};

/** Where a package stands in the order its user named the packages; lower is earlier. */
export type OrderOf = (pkg: PackageId | undefined) => number;

export type Choice = {
    /** The entry that answers. */
    entry: IndexEntry;
    /** The step of the rule that answered. */
    scope: "own" | "dependencies" | "loaded";
    /** Every entry of that step that passed the filters: what the answer was chosen among. */
    candidates: IndexEntry[];
    /** The candidates of the version chosen, in the order of the packages; more than one is a tie. */
    tied: IndexEntry[];
    /** The package of the reference is known, and neither it nor what it depends on has the url. */
    outside: boolean;
};

/** The version of a resource: its own, or the version of its package when it has none. */
export const versionOf = (entry: IndexEntry): string | undefined => entry.version ?? entry.package?.version;

const keyOf = (pkg: PackageId): string => `${pkg.name}#${pkg.version}`;

/**
 * Everything `context` depends on, directly or through its dependencies — breadth first.
 *
 * `edges`: the dependencies as they are written, each once by name and version — two packages
 * that name two versions of a third give two edges, and neither hides the other. What a
 * catalog is asked for (`rankCandidates`): a package named here may not be held.
 *
 * `held`: the packages of the manager those edges lead to, each walked by its own manifest. An
 * edge leads to the version it names when that version is held — and then to no other, whether
 * or not it has what is looked for. When it is not held (a range, or another version), the edge
 * leads to every version of that package that is, and each is walked.
 */
export function dependencyClosure(context: PackageId, packages: Packages): { edges: PackageId[]; held: PackageId[] } {
    const edges: PackageId[] = [];
    const held: PackageId[] = [];
    const seenEdges = new Set<string>([keyOf(context)]);
    const seenHeld = new Set<string>([keyOf(context)]);
    let level: PackageId[] = [context];
    while (level.length > 0) {
        const next: PackageId[] = [];
        for (const pkg of level) {
            for (const [name, version] of Object.entries(packages.dependenciesOf(pkg) ?? {})) {
                const edge = { name, version };
                if (!seenEdges.has(keyOf(edge))) {
                    seenEdges.add(keyOf(edge));
                    edges.push(edge);
                }
                const versions = packages.versionsOf(name);
                for (const target of versions.includes(version) ? [version] : versions) {
                    const to = { name, version: target };
                    if (seenHeld.has(keyOf(to))) continue;
                    seenHeld.add(keyOf(to));
                    held.push(to);
                    next.push(to);
                }
            }
        }
        level = next;
    }
    return { edges, held };
}

/**
 * Orders catalog candidates for `resolveMissing`: the packages the package of the reference
 * depends on (`closure`, nearest first) — in the very version it names, a range names none —
 * then the version asked for, then the newest. A catalog knows the versions of packages, not of
 * the resources in them: the first candidate that has the url is installed, and the rule above
 * chooses among what is loaded.
 */
export function rankCandidates<T extends { name: string; version: string }>(
    candidates: readonly T[],
    closure: readonly PackageId[],
    version: string | undefined,
): T[] {
    const place = new Map(closure.map((pkg, i) => [keyOf(pkg), i] as const));
    const inClosure = (e: T): number => place.get(keyOf(e)) ?? Number.MAX_SAFE_INTEGER;
    const asked = (e: T): number => (version && e.version === version ? 1 : 0);
    const compare = compareBy(schemeOf(candidates.map((e) => e.version)));
    return [...candidates].sort(
        (a, b) => inClosure(a) - inClosure(b) || asked(b) - asked(a) || compare(b.version, a.version),
    );
}

// The most recent of the candidates, and every candidate of that version in the order of the
// packages. One scheme for the whole set (version.ts).
function mostRecent(candidates: IndexEntry[], orderOf: OrderOf | undefined): Pick<Choice, "entry" | "tied"> {
    const versions = candidates.map(versionOf);
    // Neither the resource nor its package has a version: it is the latest.
    let top = candidates.filter((_, i) => versions[i] === undefined);
    if (top.length === 0) {
        const known = versions as string[];
        const compare = compareBy(schemeOf(known));
        let best = known[0] as string;
        for (const version of known) if (compare(version, best) > 0) best = version;
        top = candidates.filter((_, i) => compare(known[i] as string, best) === 0);
    }
    // A stable sort: packages of the same place keep the order of the index.
    const tied = orderOf ? [...top].sort((a, b) => orderOf(a.package) - orderOf(b.package)) : top;
    return { entry: tied[0] as IndexEntry, tied };
}

export function pickEntry(
    entries: readonly IndexEntry[],
    options: PickOptions | undefined,
    packages: Packages,
    orderOf?: OrderOf,
): Choice | undefined {
    let pool = [...entries];
    if (options?.package) pool = pool.filter((e) => e.package?.name === options.package);
    if (options?.version) pool = pool.filter((e) => versionOf(e) === options.version);
    if (pool.length === 0) return undefined;
    const among = (scope: Choice["scope"], candidates: IndexEntry[], outside: boolean): Choice => ({
        ...mostRecent(candidates, orderOf),
        scope,
        candidates,
        outside,
    });
    const context = options?.sourceContext?.package;
    if (!context) return among("loaded", pool, false);
    const own = pool.filter((e) => e.package?.name === context.name && e.package?.version === context.version);
    if (own.length > 0) return among("own", own, false);
    // A package the manager does not hold (or holds in another version) says nothing of what it
    // depends on: its context is not known, and that is not "outside" it.
    if (packages.dependenciesOf(context) === undefined) return among("loaded", pool, false);
    // Which packages the context reaches is asked of the packages, never of the candidates: a
    // dependency that is held and has not the url does not let another version of it answer.
    const reached = new Set(dependencyClosure(context, packages).held.map(keyOf));
    const within = pool.filter((e) => e.package !== undefined && reached.has(keyOf(e.package)));
    if (within.length > 0) return among("dependencies", within, false);
    return among("loaded", pool, true);
}

const idOf = (pkg: PackageId): PackageId => ({ name: pkg.name, version: pkg.version });
const packageText = (pkg: PackageId | undefined): string => (pkg ? `${pkg.name}#${pkg.version}` : "no package");

// The same JSON, whatever the order of its keys.
const canonicalJson = (value: unknown): string =>
    JSON.stringify(value, (_key, v: unknown) =>
        v !== null && typeof v === "object" && !Array.isArray(v)
            ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
            : v,
    );

const CHOICE_OUTSIDE = new Set(["loaded", "error"]);
const CHOICE_SEVERAL = new Set(["newest", "error", "errorIfDifferent"]);

/** `Config.choice` as it is used, or INVALID_CONFIG: a misspelt mode is not the default. */
export function checkedChoice(choice: ChoiceConfig | undefined): Required<ChoiceConfig> {
    if (choice !== undefined && (choice === null || typeof choice !== "object" || Array.isArray(choice))) {
        throw new FcmError("INVALID_CONFIG", `choice is an object, not ${JSON.stringify(choice)}`);
    }
    const outsideContext = choice?.outsideContext === undefined ? "loaded" : choice.outsideContext;
    const several = choice?.several === undefined ? "newest" : choice.several;
    if (!CHOICE_OUTSIDE.has(outsideContext)) {
        throw new FcmError(
            "INVALID_CONFIG",
            `choice.outsideContext is "loaded" or "error", not ${JSON.stringify(outsideContext)}`,
        );
    }
    if (!CHOICE_SEVERAL.has(several)) {
        throw new FcmError(
            "INVALID_CONFIG",
            `choice.several is "newest", "error" or "errorIfDifferent", not ${JSON.stringify(several)}`,
        );
    }
    return { outsideContext, several };
}

/**
 * What the settings of the manager make of a choice: the entry, and what there is to say about
 * it (`report()`); or an error — `OUTSIDE_CONTEXT`, `AMBIGUOUS`. `contentOf` reads a candidate,
 * only when the setting asks whether the candidates are the same resource.
 */
export async function settleChoice(
    url: string,
    options: PickOptions | undefined,
    choice: Choice,
    settings: Required<ChoiceConfig>,
    contentOf: (entry: IndexEntry) => Promise<unknown>,
): Promise<{ entry: IndexEntry; said: ReportEntry[] }> {
    const said: ReportEntry[] = [];
    const context = options?.sourceContext?.package;
    const chosenVersion = versionOf(choice.entry);
    if (choice.outside && context) {
        if (settings.outsideContext === "error") {
            throw new FcmError(
                "OUTSIDE_CONTEXT",
                `${url} is neither in ${packageText(context)} nor in a package it depends on (it is in ${choice.candidates
                    .map((e) => packageText(e.package))
                    .join(", ")})`,
            );
        }
        said.push({
            kind: "outside-context",
            url,
            // Name, then version, whatever the order the question wrote them in: one thing
            // said is one entry of the report.
            context: { name: context.name, version: context.version },
            ...(choice.entry.package ? { package: idOf(choice.entry.package) } : {}),
            ...(chosenVersion !== undefined ? { version: chosenVersion } : {}),
        });
    }
    if (choice.candidates.length > 1 && settings.several !== "newest") {
        const ambiguous = () =>
            new FcmError(
                "AMBIGUOUS",
                `${url}: ${choice.candidates.length} resources could answer — ${choice.candidates
                    .map((e) => `${versionOf(e) ?? "no version"} in ${packageText(e.package)}`)
                    .join(", ")}`,
            );
        if (settings.several === "error") throw ambiguous();
        const contents = await Promise.all(choice.candidates.map(async (e) => canonicalJson(await contentOf(e))));
        if (contents.some((content) => content !== contents[0])) throw ambiguous();
    }
    if (choice.tied.length > 1) {
        said.push({
            kind: "same-version",
            url,
            ...(chosenVersion !== undefined ? { version: chosenVersion } : {}),
            packages: choice.tied.flatMap((e) => (e.package ? [idOf(e.package)] : [])),
            ...(choice.entry.package ? { chosen: idOf(choice.entry.package) } : {}),
        });
    }
    return { entry: choice.entry, said };
}
