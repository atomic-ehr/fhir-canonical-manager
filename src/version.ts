// The order of versions (docs/pinning.md, "Choosing the most recent version").
//
// HL7 says how to tell which of several versions of one resource is the most recent: a version
// that looks like semver is compared as semver, one that looks like a date as a date, and
// anything else — or a set that is not of one kind — alphabetically. The date of a resource is
// not asked: it is changed as resources are copied around.
//
// One scheme is chosen for the whole set and every pair is compared by it. Choosing a scheme
// pair by pair would give an order that is not an order (a < b by semver, b < c by text,
// c < a by date).

// semver order: numbers compare as numbers, a pre-release is lower than its release.
const compareIds = (x: string, y: string): number => {
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    // As numbers of any length: a build stamp of twenty digits is past what a double tells apart.
    if (nx && ny) {
        const a = BigInt(x);
        const b = BigInt(y);
        if (a === b) return 0;
        return a < b ? -1 : 1;
    }
    if (nx) return -1;
    if (ny) return 1;
    if (x === y) return 0;
    return x < y ? -1 : 1;
};

export const compareSemver = (a: string, b: string): number => {
    const split = (v: string): [string[], string[]] => {
        const core = v.split("+")[0] ?? "";
        const dash = core.indexOf("-");
        const main = dash < 0 ? core : core.slice(0, dash);
        const pre = dash < 0 ? "" : core.slice(dash + 1);
        return [main.split("."), pre === "" ? [] : pre.split(".")];
    };
    const [ma, pa] = split(a);
    const [mb, pb] = split(b);
    for (let i = 0; i < Math.max(ma.length, mb.length); i++) {
        const c = compareIds(ma[i] ?? "0", mb[i] ?? "0");
        if (c !== 0) return c;
    }
    if (pa.length === 0 || pb.length === 0) return pb.length - pa.length;
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = pa[i];
        const y = pb[i];
        if (x === undefined) return -1;
        if (y === undefined) return 1;
        const c = compareIds(x, y);
        if (c !== 0) return c;
    }
    return 0;
};

// major.minor at least, any number of parts, an optional pre-release and build: 4.0.1, 5.2.0,
// 1.0, 6.1.0-snapshot1, 0.1.0-ballot.2+build.
const SEMVER = /^\d+\.\d+(\.\d+)*(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
// A year, a month or a day, with or without dashes: 2024, 2024-06, 2024-06-30, 20240630.
const DATE = /^\d{4}(-?\d{2}(-?\d{2})?)?$/;

export type VersionScheme = "semver" | "date" | "text";

/** The one scheme every version of the set fits: semver, else date, else text. */
export const schemeOf = (versions: readonly string[]): VersionScheme => {
    if (versions.every((v) => SEMVER.test(v))) return "semver";
    if (versions.every((v) => DATE.test(v))) return "date";
    return "text";
};

const compareText = (a: string, b: string): number => {
    if (a === b) return 0;
    return a < b ? -1 : 1;
};

/** Compares two versions of a set by its scheme: below zero when `a` is the older. */
export const compareBy = (scheme: VersionScheme): ((a: string, b: string) => number) => {
    if (scheme === "semver") return compareSemver;
    // A date without its dashes is in order as text; a year is older than a day of it.
    if (scheme === "date") return (a, b) => compareText(a.replaceAll("-", ""), b.replaceAll("-", ""));
    return compareText;
};
