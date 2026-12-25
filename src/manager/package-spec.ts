import * as Path from "node:path";
import { namedReference } from "../cache.js";
import { FcmError } from "../errors.js";
import type { PackageId } from "../types/index.js";

export const isPathSpec = (spec: string): boolean => {
    return spec.startsWith("./") || spec.startsWith("../") || Path.isAbsolute(spec);
};

export const normalizePackageSpec = (spec: string): string => {
    if (isPathSpec(spec)) {
        return Path.resolve(spec);
    }
    return spec;
};

// A scope may have dots (@my.org/pkg), a version build metadata (1.0.0+build.5). A range (^1,
// ~1.2) is not a version: a list of packages names what is installed, not what would do.
const PACKAGE_NAME = /^(@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+$/;
export const PACKAGE_VERSION = /^[a-zA-Z0-9._+-]+$/;

// The FHIR specification is published as packages named hl7.fhir.r<N>[b].<part>: core, corexml,
// elements, examples, expansions, search. The whole pattern is taken as the specification's, not
// the six parts published so far: a part it adds later (`hl7.fhir.r7.<new>`) is held back like
// the others without a change here, and no implementation guide is named this way. The name is
// the only thing that tells them: the `kind` a catalog gives is not kept right (packages2.fhir.org
// calls hl7.fhir.r5.core "fhir.ig" and hl7.fhir.r4b.examples "fhir.core").
const SPECIFICATION_PACKAGE = /^hl7\.fhir\.r\d+b?\.([a-z]+)$/;

/**
 * A package the FHIR specification itself is published as, whatever part of it:
 * `hl7.fhir.r4.core`, `hl7.fhir.r4b.examples`. Every name of the shape `hl7.fhir.r<N>[b].<part>`
 * is one, a part not published yet too.
 */
export const isSpecificationPackage = (name: string): boolean => SPECIFICATION_PACKAGE.test(name);

/** The package of the definitions of a FHIR version: `hl7.fhir.r4.core`, `hl7.fhir.r4b.core`. */
export const isCorePackage = (name: string): boolean => SPECIFICATION_PACKAGE.exec(name)?.[1] === "core";

/** A package named by where its archive is served. The scheme of a url is written in any case. */
export const isAddressSpec = (spec: string): boolean => /^https?:\/\//i.test(spec);

/**
 * What the package manager is given to install: an address, a path, or `name` / `name@version`.
 * One grammar for every place a package is named — the list of packages, the dependencies of
 * a local package, what is installed.
 */
export const isValidPackageRef = (pkg: string): boolean => {
    if (isAddressSpec(pkg)) {
        return true;
    }
    if (pkg.startsWith("/") || pkg.startsWith("./") || pkg.startsWith("../")) {
        return /^[a-zA-Z0-9_./@-]+$/.test(pkg);
    }
    const at = pkg.lastIndexOf("@");
    if (at <= 0) return PACKAGE_NAME.test(pkg);
    return PACKAGE_NAME.test(pkg.slice(0, at)) && PACKAGE_VERSION.test(pkg.slice(at + 1));
};

/**
 * A package of the registry as it is named: `name@version`, or `name` — the latest. Anything
 * else is an error and is not guessed at: `name@` is not the latest, and `name#version` (how
 * FHIR writes it) is not a package called `name#version`.
 */
export const parsePackageRef = (pkgRef: string): PackageId => {
    const trimmed = pkgRef.trim();
    const invalid = (why: string) =>
        // What is not a reference may still hold an address ( https://user:token@…, with a
        // space before it): it is named without who asks, or not at all.
        new FcmError("INVALID_PACKAGE_REF", `Invalid package reference ${namedReference(pkgRef)}: ${why}`);
    if (!trimmed) throw invalid("it is empty");
    if (trimmed.includes("#")) throw invalid("a package is named name@version, not name#version");
    const at = trimmed.lastIndexOf("@");
    const name = at > 0 ? trimmed.slice(0, at) : trimmed;
    if (!PACKAGE_NAME.test(name)) throw invalid("the name is not a package name");
    if (at <= 0) return { name, version: "latest" };
    const version = trimmed.slice(at + 1);
    if (!version) throw invalid("the version after @ is empty — leave the @ out for the latest");
    if (!PACKAGE_VERSION.test(version)) {
        throw invalid("the version is not a version or a tag — a range (^1, ~1.2) is not taken");
    }
    return { name, version };
};

/**
 * The tag a package of the registry is named by, when it is named by one: a version begins
 * with a digit, or with a `v` and a digit (`v1.0.0` is the version 1.0.0 to bun and to npm,
 * and neither takes it as a tag); anything else after the `@` — and no `@` at all, the
 * `latest` — is a tag, a name the registry moves from one version to the next.
 */
export const tagOf = (spec: string): { name: string; tag: string } | undefined => {
    const { name, version } = parsePackageRef(spec);
    return /^v?[0-9]/.test(version) ? undefined : { name, tag: version };
};
