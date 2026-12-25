# @atomic-ehr/fhir-canonical-manager

[![npm canary](https://img.shields.io/npm/v/@atomic-ehr/fhir-canonical-manager/canary.svg?label=canary)](https://www.npmjs.com/package/@atomic-ehr/fhir-canonical-manager/v/canary)
[![npm version](https://img.shields.io/npm/v/@atomic-ehr/fhir-canonical-manager.svg)](https://www.npmjs.com/package/@atomic-ehr/fhir-canonical-manager)
[![CI](https://github.com/atomic-ehr/fhir-canonical-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/atomic-ehr/fhir-canonical-manager/actions/workflows/ci.yml)

A TypeScript package manager for FHIR resources that provides canonical URL resolution. This library helps you discover, resolve, and manage FHIR packages and their resources through a simple, functional API.

> Moving code from an older version (ids, misses, which entry answers, `revision()`, one cache shared
> with fhirschema): [docs/migrating-to-ctx.md](docs/migrating-to-ctx.md).

## Features

- 🚀 **Automatic Package Management** - Automatically installs and manages FHIR packages
- 💾 **Persistent Caching** - Caches package metadata to disk for fast subsequent loads
- 🔍 **Canonical URL Resolution** - Resolve canonical URLs to specific resource versions
- 📦 **Multiple Package Support** - Work with multiple FHIR packages simultaneously
- 🎯 **Flexible Search** - Search resources by type, kind, URL, version, or package
- ⚡ **Performance Optimized** - In-memory cache with disk persistence
- 🛠️ **TypeScript First** - Full TypeScript support with comprehensive types
- 🩹 **Package Defect Handling** - Composable patches, canonical exclusion, index recovery, and a diagnostics report
- 🖥️ **CLI Tool** - Command-line interface for package management and resource discovery

## Installation

```bash
bun install @atomic-ehr/fhir-canonical-manager
# or
npm install @atomic-ehr/fhir-canonical-manager
```

## Quick Start

```typescript
import { CanonicalManager } from '@atomic-ehr/fhir-canonical-manager';

// Create and initialize the manager
const manager = CanonicalManager({
    packages: ["hl7.fhir.r4.core"],
    workingDir: "tmp/fhir",
    registry: "https://fs.get-ig.org/pkgs/" // optional, default registry
});

await manager.init();

// Resolve and read a resource
const resource = await manager.resolve('http://hl7.org/fhir/StructureDefinition/Patient');
console.log(resource.url); // http://hl7.org/fhir/StructureDefinition/Patient
```

## CLI Usage

The package includes a powerful command-line interface (`fcm`) for managing FHIR packages and searching resources without writing code.

### Installation

```bash
# Install globally
npm install -g @atomic-ehr/fhir-canonical-manager

# Or use with npx
npx @atomic-ehr/fhir-canonical-manager

# Or run directly with bunx
bunx @atomic-ehr/fhir-canonical-manager
```

### Getting Started

```bash
# Create a new project and initialize with FHIR packages
mkdir my-fhir-project && cd my-fhir-project
fcm init hl7.fhir.r4.core

# Search for resources
fcm search Patient

# Get a specific resource
fcm resolve http://hl7.org/fhir/StructureDefinition/Patient
```

### Commands

#### `fcm init`
Initialize FHIR packages in the current directory.

```bash
# Initialize with packages
fcm init hl7.fhir.r4.core hl7.fhir.us.core@5.0.1

# With custom registry
fcm init hl7.fhir.r4.core --registry https://packages.simplifier.net

# Initialize from existing package.json
fcm init
```

The packages are installed and indexed by the manager, the way a program gets them, with the
`registry` and `packageManager` of the `fcm` section. Every command works in one folder of its own
inside the project, `.fcm/` (see "Directory Structure") — add it to `.gitignore`. Nothing else of the
project is written: not its `node_modules`, not its `dependencies`, not its `README.md`. A program
that imports a FHIR package from `node_modules` installs it itself.

The `package.json` is written only when the install worked. One that is there and is not JSON, or
whose `fcm` section has another shape (`packages` is a list of strings, `registry` a string,
`packageManager` is `bun` or `npm`), is an error that names the field — never replaced, never read
as "not set". The default registry is for a `registry` that is not there: an empty one, or
`--registry` with no address after it, is an error.

Configuration is stored in `package.json`:
```json
{
  "fcm": {
    "packages": ["hl7.fhir.r4.core", "hl7.fhir.us.core@5.0.1"],
    "registry": "https://fs.get-ig.org/pkgs/"
  }
}
```

#### `fcm list`
List installed packages or resources.

```bash
# List all packages
fcm list

# List resources in a package
fcm list hl7.fhir.r4.core

# Filter by type
fcm list hl7.fhir.r4.core --type StructureDefinition

# Output as JSON
fcm list --json
```

#### `fcm search`
Search for resources with advanced filtering and prefix matching capabilities.

**Basic Usage:**
```bash
# Search by URL pattern
fcm search Patient

# Prefix search - space-separated terms match URL components
fcm search str def pat  # Matches: StructureDefinition/Patient
```

**Resource Type Shortcuts:**
```bash
fcm search -sd          # All StructureDefinitions
fcm search -cs          # All CodeSystems
fcm search -vs          # All ValueSets
fcm search -sd patient  # Patient-related StructureDefinitions
```

**Advanced Filtering:**
```bash
# Filter by type (-t)
fcm search -t Extension              # All Extensions
fcm search -t Patient                # Resources with type="Patient"
fcm search -sd -t Patient            # Patient StructureDefinition specifically

# Filter by kind (-k)
fcm search -k resource               # All resources (Patient, Observation, etc.)
fcm search -k complex-type           # All complex types (HumanName, Address, etc.)
fcm search -k primitive-type         # All primitive types (string, boolean, etc.)

# Combine filters
fcm search -t Extension -k complex-type  # All Extension complex types
fcm search -sd pat -t Extension          # Patient-related Extensions

# Filter by package
fcm search allergy --package hl7.fhir.us.core

# Output as JSON
fcm search Patient --json
```

**Output Format:**
By default, results are displayed one per line in the format:
```
url, {"resourceType":"...", "kind":"...", "type":"..."}
```

Example output:
```
http://hl7.org/fhir/StructureDefinition/Patient, {"resourceType":"StructureDefinition","kind":"resource","type":"Patient"}
```

#### `fcm resolve`
Get a resource by its canonical URL.

```bash
# Display resource
fcm resolve http://hl7.org/fhir/StructureDefinition/Patient

# Save to file
fcm resolve http://hl7.org/fhir/ValueSet/administrative-gender > gender.json

# Show only specific fields
fcm resolve http://hl7.org/fhir/StructureDefinition/Patient --fields url,type,kind
```

#### `fcm searchparam`
Display search parameters for a specific FHIR resource type.

```bash
# Display search parameters for Patient resource
fcm searchparam Patient

# Output as JSON
fcm searchparam Observation --format json

# Export as CSV for spreadsheet analysis
fcm searchparam Encounter --format csv > encounter-params.csv
```

**Output Formats:**
- **table** (default): Displays each parameter in a multiline format with full data
- **json**: Outputs as JSON array with code, type, expression, and url fields  
- **csv**: Exports as CSV for spreadsheet analysis

Example output (table format):
```
Code:       active
Type:       token
Expression: Patient.active
URL:        http://hl7.org/fhir/SearchParameter/Patient-active
---
Code:       address
Type:       string
Expression: Patient.address | Person.address | Practitioner.address |
            RelatedPerson.address
URL:        http://hl7.org/fhir/SearchParameter/individual-address
---
Code:       identifier
Type:       token
Expression: Patient.identifier
URL:        http://hl7.org/fhir/SearchParameter/Patient-identifier
---

Total: 29 search parameters
```

#### `fcm prune`
Remove from `.fcm/` what the packages of the `fcm` section no longer use: the cache folders of earlier
package lists and the copies kept for them. It prints what it removed.

```bash
fcm prune

# The removed paths as a JSON array
fcm prune --json
```

### CLI Examples

```bash
# Set up a new FHIR project
mkdir my-fhir-project && cd my-fhir-project
fcm init hl7.fhir.r4.core

# Search for Observation-related resources
fcm search observation

# Get a specific resource and save it
fcm resolve http://hl7.org/fhir/StructureDefinition/Observation > observation.json

# List all ValueSets in JSON format
fcm search --type ValueSet --json > valuesets.json
```

### Quick Reference

| Task | Command |
|------|---------|
| Initialize project | `fcm init hl7.fhir.r4.core` |
| List packages | `fcm list` |
| List package resources | `fcm list hl7.fhir.r4.core` |
| Search all resources | `fcm search` |
| Search by name | `fcm search Patient` |
| Search with prefix | `fcm search str def pat` |
| All StructureDefinitions | `fcm search -sd` |
| All CodeSystems | `fcm search -cs` |
| All ValueSets | `fcm search -vs` |
| Filter by type | `fcm search -t Extension` |
| Filter by kind | `fcm search -k resource` |
| Combine filters | `fcm search -sd -t Patient` |
| Get resource | `fcm resolve <url>` |
| Get search parameters | `fcm searchparam Patient` |
| Export as JSON | `fcm search --json` |
| Export params as CSV | `fcm searchparam Patient --format csv` |
| Remove old cache folders | `fcm prune` |
| Help | `fcm --help` |

## Core Concepts

### Package Management

The manager automatically handles FHIR package installation:

1. Creates a working directory if it doesn't exist
2. Installs the listed FHIR packages with the package manager (`bun` or `npm`) into a folder of its
   own under the working directory — one folder per list of packages and settings (the cache key)
3. Scans packages for `.index.json` files
4. Builds an in-memory index of all resources
5. Persists the index beside the installed packages (see "Directory Structure")

### Resource Resolution

Resources are identified by:
- **Canonical URL**: The unique identifier for a FHIR resource
- **Reference ID**: An opaque, deterministic hash based on package and file path
- **Package Context**: Optional package name/version constraints

## API Reference

### `CanonicalManager(config)`

Creates a new instance of the canonical manager.

```typescript
interface Config {
  packages: string[];               // FHIR packages to install (e.g., ["hl7.fhir.r4.core"])
  workingDir: string;               // Directory for packages and cache
  registry?: string;                // NPM registry URL; left out — the default one, empty — INVALID_CONFIG
  dropCache?: boolean;              // Rebuild the cache instead of loading it from disk
  patches?: Partial<Patches>;       // Per-phase handler lists (see "Patches & defect handling")
  packageIndex?: PackageIndexMode;  // How to treat shipped .index.json files (default "use")
  choice?: ChoiceConfig;            // A url outside its context, or with several answers: answer or fail (see "Which entry answers")
  cache?: Cache;                    // Where what can be computed again is kept: createCache(), shared with other libraries (docs/cache.md)
  /** @deprecated use `patches` — equivalent to package/resource handlers */
  preprocessPackage?: (ctx: PreprocessContext) => PreprocessContext;
  /** @deprecated use `packageIndex` */
  ignorePackageIndex?: boolean;
  resolveMissing?: ResolveMissingConfig; // Off by default — see "Finding what is not installed"
  skipLocalDependencyInstall?: boolean; // Local packages: do not install their dependencies (was the env FCM_SKIP_LOCAL_DEP_INSTALL)
}
```

Example:
```typescript
const manager = CanonicalManager({
    packages: [
        "hl7.fhir.r4.core",
        "hl7.fhir.us.core@5.0.1"
    ],
    workingDir: "./fhir-packages",
    registry: "https://fs.get-ig.org/pkgs/"
});
```

### Patches & defect handling

Real-world FHIR packages ship defects (missing dependencies, canonical URL typos,
unavailable ValueSet bindings, cross-version type references, corrupt `.index.json`).
CanonicalManager exposes three knobs to work around them.

#### `packageIndex` — how to treat shipped `.index.json`

```typescript
type PackageIndexMode = "use" | "recover" | "regenerate";
```

- **`"use"`** (default): trust the shipped index; scan the directory only if it's
  absent. A corrupt index is **warned** about but not worked around (matches prior behavior).
- **`"recover"`**: use the index, but fall back to a **per-package** directory scan when
  it's corrupt or incomplete (unparseable, or references files missing on disk).
- **`"regenerate"`**: ignore shipped indexes and always scan.

The index of the `examples` folder of a package is read by the same rule as the index of the package: a
corrupt one is warned about under `"use"` and scanned around under `"recover"` (an `index-recovery` entry in
`report()`). An index that is there and cannot be read — permissions, a folder under its name — is not a
corrupt index: it is `IO_FAILED`, in every mode. Only an index that is not there means "no index".

The mode is part of the cache key, with the registry (without its user name and password) and
`skipLocalDependencyInstall`: the same packages under another of these are another record on disk. The list
of packages is in the key in the order it is written — which version of a shared dependency is installed
depends on which package is reached first. A record is read while the lock file beside it (`bun.lock`,
`package-lock.json`) is the one it was written with; one that appeared, changed or went since means the
folder is not what the record describes, and the index is built again. Packages are indexed in the order of
their names, not in the order the disk lists them.

`ignorePackageIndex` is a deprecated alias (`true` → `"regenerate"`, `false` → `"use"`);
setting both it and `packageIndex` throws.

#### `patches` — composable transforms and exclusions

`patches` is a single `Patches` object with an optional **list of handlers per phase**,
keyed by the value each handler transforms — `packageJson`, `indexEntry`, and `fhirResource`.
Each handler receives its package id, that value, and a diagnostics sink, and returns a
transformed value or `undefined` to no-op; the handlers in a phase run left-to-right. The
`indexEntry` handlers may also return `null` to **drop** the canonical (it never enters the
index). Provide only the phases you need; the deprecated `preprocessPackage` is appended
after your packageJson/fhirResource handlers.

```typescript
import type { PackagePatch } from "@atomic-ehr/fhir-canonical-manager";

// A handler is (pkg, value, report) => transformedValue | undefined.
// Fix a package's declared version at the package phase:
const fixVersion: PackagePatch = (pkg, packageJson) => ({ ...packageJson, version: "1.2.3" });

// patches: { packageJson: [fixVersion] }
```

The bundled patch helpers are exported from the `@atomic-ehr/fhir-canonical-manager/patch` subpath:

- **Scoping combinators** — `inPackage(match, [handlers])` applies handlers only to matching packages (name, `"name#version"`, `{name, version}`, or predicate) and nests; `inResource(url, [handlers])` scopes resource handlers to one canonical.
- **Manifest fixes** (`packageJson` phase) — `ensureDependency(deps)` makes a package declare each dependency at the given version (adds missing ones, adjusts mismatched ones, never adds a package to itself); `renamePackage(from, to)` fixes a typo'd manifest name.
- **Resource fixes** (`fhirResource` phase) — `replaceText(from, to)` substitutes a string throughout the serialized body (typo'd canonicals, wrong reference targets, unavailable ValueSet bindings — scope it!); `ensureCodes(url, codes)` appends missing codes to a CodeSystem without touching existing concepts; `patchElement(elementId, (element) => element)` rewrites one StructureDefinition element (snapshot and differential) — e.g. widen or narrow its reference targets; scope it with `inResource(url, [...])`.
- **Index fixes** (`indexEntry` phase) — `excludeCanonical({package?, url, reason})` drops a canonical from the index (output *and* resolution), recording the reason in `report()`.
- **Plumbing** — `applyPatches`, `matchPackage`.

For example, `excludeCanonical` dropping a canonical (e.g. an R4 extension that references an R5-only type):

```typescript
import { CanonicalManager } from "@atomic-ehr/fhir-canonical-manager";
import { excludeCanonical } from "@atomic-ehr/fhir-canonical-manager/patch";

const manager = CanonicalManager({
    packages: ["hl7.fhir.uv.extensions.r4"],
    workingDir: "./fhir-packages",
    patches: {
        indexEntry: [
            excludeCanonical({
                url: "http://hl7.org/fhir/StructureDefinition/specimen-additive",
                reason: "Uses CodeableReference, not available in R4",
            }),
        ],
    },
});
```

> **Caching note:** the on-disk index records what the packages ship, so managers with
> different `patches` can share a working directory.
>
> - `indexEntry` and `fhirResource` run per load and per read — change them freely.
> - `packageJson` also runs at install and scan time and is part of the cached package
>   metadata, so changing it still needs `dropCache: true` (or a cleared working dir).

#### `report()` — why you see what you see

```typescript
const report = manager.report(); // ReportEntry[]
//   { kind: "index-recovery"; package; reason; recovered }
//   | { kind: "exclusion"; package; url; reason }
//   | { kind: "deprecation"; message }
//   | { kind: "fetched"; url; package; from: "catalog" }   // resolveMissing
//   | { kind: "fetch-failed"; url; package?; reason }       // resolveMissing: catalog, download or install failed
//   | { kind: "skipped"; file; reason }                     // a resource file of a package that could not be read
//   | { kind: "outside-context"; url; context; package?; version? }   // answered from outside the package of the reference
//   | { kind: "same-version"; url; version?; packages; chosen? }      // one version of a url in several packages
```

Returns a record of every defect-handling action taken (index recoveries, exclusions,
deprecation notices), so downstream tools can explain why a canonical is missing or changed.

> **Cached-run caveat:** `exclusion` entries are recorded on every run, cached or not, because
> the `indexEntry` phase runs on every load. `index-recovery` entries are only produced while
> **building** the index, so a cached run reports nothing for them — use `dropCache: true` to
> rebuild if you need to see why a package's index was repaired.

### Finding what is not installed: `resolveMissing`

Off by default: `resolveEntry` / `resolve` answer only from the installed packages and throw
on a miss. With `resolveMissing` set, a miss on an absolute `http(s)` canonical asks the
package catalog which package defines it, installs that package the ordinary way (the
package manager, with its dependencies) and looks again. Nothing goes to the network unless
this option is given.

```typescript
const manager = CanonicalManager({
    packages: ["hl7.fhir.r4.core@4.0.1"],
    workingDir: "./fhir-packages",
    resolveMissing: {
        catalog: "https://packages2.fhir.org/packages", // GET <catalog>/catalog?canonical=<url>
        fhirVersion: "4.0.1",                           // only packages of this FHIR version
        maxInstalls: 10,                                // per manager; default 10
        allowCore: false,                               // the packages of the specification too; default false
        // fetch: myFetch,                              // default globalThis.fetch
    },
});
await manager.init();
await manager.resolveEntry(
    "http://fhir.org/guides/onc/us-quality-core/StructureDefinition/us-quality-core-patient",
); // installs fhir.onc.us-quality-core (and what it depends on), then answers
```

- Only the outer `resolveEntry` / `resolve` installs. The lookup inside it reads the index
  only.
- `version` and `package` are filters; `sourceContext` never replaces them. Which of the entries
  that pass them answers is one rule for every manager — [Which entry answers](#which-entry-answers).
  A url that is loaded, even outside the context of the reference, is answered from what is loaded:
  the catalog is asked only for a url nothing loaded answers.
- Candidates: the packages the catalog names for the url whose `fhirVersion` is the same
  FHIR major.minor (an entry without one is not taken); the packages the FHIR specification
  itself is published as (`hl7.fhir.r<N>.core` and every other part: `corexml`, `elements`,
  `examples`, `expansions`, `search`; `r4b` too — any name of the shape
  `hl7.fhir.r<N>[b].<part>`, which is the specification's alone) are not installed this way unless
  `allowCore: true` — `hl7.fhir.r4.examples` holds every definition of the core, and a catalog
  names it for them; with `package` asked for, only that package. Order: the packages the package in `sourceContext`
  depends on — directly or through its dependencies, nearest first, each in the version that is
  named (a range, `^1.0.0`, names none) — then the version asked for, then the newest. A catalog
  knows the versions of packages, not of the resources in them: the first candidate that has the
  url is installed, and the rule chooses among what is loaded then.
- The index holds one version of a package. A package that is already installed — by
  `packages`, by hand or by an earlier answer — is never installed again in another
  version: asking for a version of its resource that it does not have is a miss, and what
  an earlier answer gave stays.
- Before anything is installed, the downloaded `.tgz` is read: its `package/package.json`
  must name the candidate's name and version and list a FHIR version of the same
  major.minor. Anything else — another package, a broken archive — is skipped and its
  file is not kept.
- The package is installed with `addTgzPackage` from
  `<workingDir>/resolve-missing/<name>-<version>-<digest>.tgz`, where the digest is that of
  the bytes checked above: what is installed is exactly what was checked. A file of an earlier
  run with the same bytes is used again; one with other bytes under that name is neither read
  nor overwritten (the new archive gets a `-1`, `-2` … suffix). The
  install is kept only if the question is then answered with all its filters (`version`,
  `package`, `sourceContext`); otherwise it is undone — the package list and the index go back to what they were, and
  the file is removed only if this attempt wrote it — and the next candidate is tried.
- Installs run one at a time. A question asked while another installs waits and then
  looks again, so two questions at once download a package once; `searchEntries`, `read`
  and `resolveEntry` wait for a running install instead of failing.
- `maxInstalls` counts every download started, successful or not; at zero the catalog is
  not asked.
- A question that could not be answered — url, version, package and the context package —
  is remembered and not asked again; another version of the same url still is. A catalog
  that does not answer (an error status, no connection) is not remembered. `flushCache()` forgets what
  was remembered — the next question asks the catalog again; it does not give `maxInstalls` back, that is
  the limit of the manager.
- `report()` lists every install: `{ kind: "fetched"; url; package; from: "catalog" }`.

### `init(): Promise<void>`

Initializes the manager. This method:
- Ensures working directory exists
- Checks for existing cache
- If no cache: installs packages and builds index
- If cache exists: loads from disk (fast startup)

```typescript
await manager.init();
```

### `resolve(url, options?): Promise<Resource>`

Resolves a canonical URL directly to a FHIR resource.

```typescript
// Simple resolution
const patient = await manager.resolve(
    'http://hl7.org/fhir/StructureDefinition/Patient'
);

// With package constraint
const patient = await manager.resolve(
    'http://hl7.org/fhir/StructureDefinition/Patient',
    { package: 'hl7.fhir.r4.core' }
);

// With version constraint
const patient = await manager.resolve(
    'http://hl7.org/fhir/StructureDefinition/Patient',
    { version: '4.0.1' }
);
```

### `resolveEntry(url, options?): Promise<IndexEntry>`

Resolves a canonical URL to an index entry (metadata only).

```typescript
const entry = await manager.resolveEntry(
    'http://hl7.org/fhir/StructureDefinition/Patient'
);

console.log(entry);
// {
//   id: "opaque-reference-id",
//   resourceType: "StructureDefinition",
//   url: "http://hl7.org/fhir/StructureDefinition/Patient",
//   version: "4.0.1",
//   kind: "resource",
//   type: "Patient",
//   package: { name: "hl7.fhir.r4.core", version: "4.0.1" }
// }
```

### Which entry answers

Several packages may hold a resource of the same url — the same extension in the core package and
in the extensions pack, a profile in two versions of an IG. Which of them `resolve(url)` gives is
one rule, the same for the manager of installed packages, `createMemoryManager` and every layer of
a chain. It follows the HL7 guidance on canonical versions, kept beside this file as
[docs/pinning.md](docs/pinning.md) (source: <https://build.fhir.org/ig/FHIR/ig-guidance/en/pinning.html>).

`version` (`url|version`) and `package` are filters: that version, that package, or `NO_MATCH`.
Among the entries that pass them:

1. **The package the reference is written in** (`sourceContext.package`, name and version)
   answers, if it has the url.
2. Else **every package it depends on** — its `package.json` `dependencies`, and theirs, all the
   way down. All of them are candidates, not the nearest one.
3. Else, or when the package of the reference is not known (a question from a REST call, a
   package the manager does not hold), **everything that is loaded**.

Within the step that answers, **the most recent version of the resource** wins:

- The version of a resource is its own `version`. A resource without one has the version of its
  package (the core packages publish many resources that way); one with neither is the latest.
- Which is the most recent is told as the guidance says: versions that all look like semver are
  compared as semver (`10.0.0` after `9.0.0`, a pre-release before its release); versions that all
  look like dates (`2024-06-30`, `20240630`, `2024`) as dates; anything else — or a set that is
  not of one kind — alphabetically. One scheme is chosen for the whole set of candidates, so the
  order is an order. The `date` of a resource is not asked: it changes as resources are copied.
- The version of a package decides nothing by itself — the question is about the resource.

Two packages that hold **the same version** of a url is a publishing error, the guidance says, and
leaves the answer open. Here the package named first in the list of packages answers
(`Config.packages` in the order written, then the local packages as they were added; a package
that is there only as a dependency comes after them; for a manager in memory — the order of
`packages`), and `report()` says so: `{ kind: "same-version", url, version, packages, chosen }`.

What the guidance does not decide is a setting, `choice`. The defaults answer and say so:

```typescript
CanonicalManager({
    packages: [...],
    workingDir: "...",
    choice: {
        // The url is loaded, but the package of the reference neither has it nor depends on a
        // package that has — a dependency it does not declare.
        outsideContext: "loaded",   // default: the most recent loaded answers, and report() gets
                                    //   { kind: "outside-context", url, context, package, version }
                                    // "error": FcmError OUTSIDE_CONTEXT
        // More than one resource could answer, in the step that answers.
        several: "newest",          // default: the most recent
                                    // "error": FcmError AMBIGUOUS
                                    // "errorIfDifferent": AMBIGUOUS unless they are the same resource
    },
});
```

- `"errorIfDifferent"` compares the resources as their packages hold them, patches applied: the
  same JSON whatever the order of its keys. The version is a part of the resource, so two versions
  are two resources; what passes is one resource published in several packages.
- `AMBIGUOUS` and `OUTSIDE_CONTEXT` are not misses: `isNotFound` is false for them, and a chain
  does not go on to the next manager. Naming a `version` or a `package` narrows the question and
  does not settle it: one version of a resource may be published in two packages (a tie), and one
  package may hold several versions of it — both are judged by `several` like any other choice.
- A tie is settled by the order the packages were listed in. A package listed by its address
  (`https://…tgz`) has no name until it is installed, so in a tie it stands after the packages
  listed by name.
- A misspelt mode is `INVALID_CONFIG` when the manager is made.
- A thing is said in `report()` once for an index; a new index (a package added, `flushCache`)
  says it again when it is asked again.

```typescript
// hl7.fhir.r4.core 4.0.1 and hl7.fhir.uv.extensions.r4 5.2.0 both define patient-birthPlace
await manager.resolveEntry(BIRTH_PLACE);                                    // 5.2.0 — the most recent loaded
await manager.resolveEntry(BIRTH_PLACE, { version: "4.0.1" });              // 4.0.1 — asked for
await manager.resolveEntry(BIRTH_PLACE, {                                   // of what my.ig depends on
    sourceContext: { package: { name: "my.ig", version: "1.0.0" } },
});
```

Not done, and why: the extension `version-resolution-method` of the guidance (`package` /
`manifest` / `latest` on one reference) and a pinning manifest (a `Parameters` resource) change the
rule for one reference — that is a question the caller would have to pass with the reference, and
no caller does yet; `url|*`, `url|@` and `url|?` are instructions to the IG Publisher, not versions.
A layer of a chain (`resources`, `resolvers`) is asked before the packages and answers for the urls
it has: the rule runs inside each layer, not across them.

### Errors: `FcmError` and its `code`

Every error the manager throws on purpose is an `FcmError` with a stable `code`, so a caller
tells "there is no such definition" from a real failure without reading the message. The
messages are as before.

| code | when |
|---|---|
| `NOT_FOUND` | `resolve` / `resolveEntry`: no resource with this url is in the index |
| `NO_MATCH` | `resolve` / `resolveEntry`: the url is known, but not in the `version` / `package` asked for |
| `AMBIGUOUS` | `resolve` / `resolveEntry`: more than one resource could answer and `choice.several` says that is an error. Not a miss: `isNotFound` is false |
| `OUTSIDE_CONTEXT` | `resolve` / `resolveEntry`: the url is loaded, but neither the package of the reference nor a package it depends on has it, and `choice.outsideContext` is `"error"`. Not a miss |
| `NOT_INITIALIZED` | a method before `init()` |
| `INVALID_REFERENCE` | `read()` of an id the index does not know |
| `READ_FAILED` | a resource file of the index could not be read or parsed (`cause` holds the original error) |
| `PACKAGE_NOT_FOUND` | a package that is not installed (`packageJson()`, a dependency of the cache) |
| `INVALID_CONFIG` | the configuration contradicts itself |
| `NO_PACKAGE_MANAGER` | neither bun nor npm is found and `packageManager` is not set |
| `INSTALL_FAILED` | a package could not be installed: the `.tgz` or folder is missing, holds no FHIR resources, or bun / npm failed (`cause` holds the original error) |
| `INVALID_PACKAGE_REF` | a package reference is not `name`, `name@version`, an address or a path: `name@` (an empty version is not the latest), `name#version` (how FHIR writes it), a name with a space, a range (`name@^1` — a list names what is installed, not what would do), a Windows path (`C:\…` — give it with forward slashes). A scope may have dots (`@my.org/pkg`) and a version build metadata (`1.0.0+build.5`). Said before anything is installed — for the list of packages, `addPackages` and the dependencies of a local package |
| `PACKAGE_INVALID` | an installed package whose `package.json` is not JSON, or a patch that failed on it (`cause`) |
| `CACHE_FAILED` | the cache folder or its index exists but cannot be read, parsed or removed (`cause`; `prune()` names the path); `flushCache()` and a new `init()` rebuild it |
| `IO_FAILED` | a file or folder that exists cannot be read or created (permissions, a file where a folder should be) (`cause`) |
| `NOT_SUPPORTED` | `addPackages` / `addTgzPackage` / `addLocalPackage` of a manager in memory (`createMemoryManager`) |

```typescript
import { isNotFound } from '@atomic-ehr/fhir-canonical-manager';

try {
    return await manager.resolve(url, { version });
} catch (e) {
    if (isNotFound(e)) return undefined; // NOT_FOUND or NO_MATCH: no such definition
    throw e;                              // anything else is a failure
}
```

`isFcmError(e, code?)` checks the class and, when given, the code.

Only "there is no such file" is read as absence. Anything else — a file that cannot be read,
JSON that does not parse, a download that failed — is an error, or, where the manager can go
on without it, an entry of `report()`: a failed download is never remembered as "this
definition does not exist".

### `read(reference): Promise<Resource>`

Reads a resource using its reference — the entry `resolveEntry` or `searchEntries` gave.

```typescript
const entry = await manager.resolveEntry(url);
const resource = await manager.read(entry);
entry.id;      // the manager's own name for this resource of this package — opaque
resource.id;   // the id of the FHIR resource, as its file says it ("Patient"), or none
```

The resource is the one its package holds, patches applied: nothing of the index is written over
it. `entry.id` is not `resource.id` — two resources may share a FHIR id and one may have none, so
it cannot name an entry. A file that is another kind of resource than the index says is
`READ_FAILED`.

### `search(params): Promise<Resource[]>`

Searches and returns full resources matching criteria.

```typescript
// Get all StructureDefinitions
const structures = await manager.search({
    type: 'StructureDefinition'
});

// Get all resources of kind "resource"
const resources = await manager.search({
    kind: 'resource'
});

// Complex search
const valuesets = await manager.search({
    type: 'ValueSet',
    package: { name: 'hl7.fhir.r4.core', version: '4.0.1' }
});
```

### `searchEntries(params): Promise<IndexEntry[]>`

Searches and returns index entries (metadata only).

```typescript
// Find all CodeSystems
const entries = await manager.searchEntries({
    type: 'CodeSystem'
});

// Find by URL
const entries = await manager.searchEntries({
    url: 'http://hl7.org/fhir/StructureDefinition/Patient'
});
```

Search parameters:
- `kind?: string` - Resource kind (e.g., 'resource', 'datatype', 'primitive')
- `url?: string` - Canonical URL (exact match)
- `type?: string` - Resource type (e.g., 'StructureDefinition', 'ValueSet')
- `version?: string` - Resource version
- `package?: PackageId` - Filter by package name and version

### `packages(): Promise<PackageId[]>`

Lists all loaded packages.

```typescript
const packages = await manager.packages();
// [
//   { name: "hl7.fhir.r4.core", version: "4.0.1" },
//   { name: "hl7.fhir.us.core", version: "5.0.1" }
// ]
```

### `addPackages(packages: string[]): Promise<void>`

Add (and install if needed) extra FHIR packages at runtime.

```typescript
await manager.addPackages(
    "hl7.fhir.us.core@5.0.1",
    "hl7.fhir.us.davinci-drug-formulary"
);
```

- Accepts one or more package specifiers: name or name@version
- If manager not yet initialised, they are appended and normal `init()` flow handles install
- Already present packages are skipped (idempotent)
- New ones are installed, `node_modules` re‑scanned, cache persisted
- Resources become immediately available to `resolve`, `search`, CLI commands

Returns: `Promise<void>` (resolves when indexing is updated)

### `getSearchParametersForResource(resourceType): Promise<SearchParameter[]>`

Gets all search parameters applicable to a specific FHIR resource type.

```typescript
// Get search parameters for Patient resource
const searchParams = await manager.getSearchParametersForResource('Patient');

// Each parameter contains FHIR SearchParameter fields
searchParams.forEach(param => {
    console.log(`${param.code}: ${param.type} - ${param.expression}`);
});

// Example output:
// identifier: token - Patient.identifier
// name: string - Patient.name
// birthdate: date - Patient.birthDate
// gender: token - Patient.gender
```

Returns an array of SearchParameter resources with all FHIR fields preserved, including:
- `url`: Canonical URL of the search parameter
- `code`: Search parameter name used in queries
- `type`: Parameter type (token, string, date, reference, etc.)
- `expression`: FHIRPath expression
- `base`: Array of resource types this parameter applies to
- Additional FHIR SearchParameter fields

### `destroy(): Promise<void>`

Cleans up resources and clears cache from memory (disk cache persists).

```typescript
await manager.destroy();
```

### `prune(): Promise<string[]>`

Removes from the working directory what this manager does not name — the records of earlier package
lists, and the kept copies of archives and local folders, and the fetched archives, that its list no
longer has — and returns the absolute paths it removed. The answers and `revision()` stay as they are.

```typescript
const removed = await manager.prune();
```

A working directory keeps a record with the installed packages for every list of packages it ever had,
so one whose list changes often grows; nothing is removed unless you ask. The manager must be
initialized (`NOT_INITIALIZED`), and the directory must be this manager's alone: another manager over
it loses its files. See [docs/cache.md](docs/cache.md), "What stays on disk, and `prune()`".

### `revision(): number`

A number that grows each time what the manager answers may have changed: its index built (`init`, a
package added by `addPackages` / `addTgzPackage` / `addLocalPackage`, a package fetched by
`resolveMissing`) or dropped (`destroy`, `flushCache`). It never goes back, a question changes nothing,
and two managers count apart. It is not a count of packages — only "the same" or "not the same" means
anything.

It is for who keeps what is computed from an answer (a translated schema, a compiled profile): keep it
under the revision, and it is never given for a manager that has changed since.

```typescript
const asked = manager.revision();
const entry = await manager.resolveEntry(url);
const schema = translate(await manager.read(entry));
// The same number after the last await: the answer is of that revision and may be kept under it.
if (manager.revision() === asked) kept.set(`${asked}|${url}`, schema);
```

Read it before the question, not after: a question may itself fetch a package (`resolveMissing`).

What the number stands on:

- **An answer is a copy.** Entries, lists of entries, manifests (`packageJson`), package ids and search
  parameters are yours to change: the index is changed by a build only. A manager in memory copies the
  resources it is given, so changing them afterwards changes nothing.
- **A change is whole or not at all.** The index over a new list of packages is built beside the one in
  place — installed into a folder of its own, since the list is the cache key — and takes its place in one
  step. A package that fails to be added (`addPackages`, `addTgzPackage`, `addLocalPackage`) changes
  nothing: the index in place, its files, its report and its revision stay, and the error of the change is
  thrown. Nothing is built again to get back, so getting back cannot fail.
- **An archive is named by its own `package/package.json`** and is part of the cache key by its bytes: an
  archive replaced under the same path and added again is another package set. The bytes added are kept
  (`<workingDir>/archives/<sha256>.tgz`) and it is that copy a build installs — an archive replaced and
  not added again changes nothing. A path to an archive in `packages` is an archive added, and
  `addPackages` of that path reads it again, as `addTgzPackage` does. A list and bytes that are those of
  the index in place build nothing: adding the same package twice is not a change.
- **A local folder is copied, and the copy is what is hashed and installed** (`<workingDir>/locals/<sha256>`):
  the cache key names the very files of the index, whatever is done to the folder while it is read. A
  folder is something a person edits, so every build reads it again — edited, it is another package set
  at the next change (`addLocalPackage`, `addPackages`, `init`). Its `dependencies` are packages of the
  registry (`name@version`); a path there is `INVALID_PACKAGE_REF` — add an archive with `addTgzPackage`
  and a folder with `addLocalPackage`.
- **What can be computed again is in a cache, the rest is state.** The lists of search parameters (and,
  for `createXverResolver`, the tables, the type kinds and the definitions) are kept in a cache of
  `@atomic-ehr/core` — `Config.cache`, the one an application shares between its libraries, or the
  manager's own — and forgotten whenever the index changes. The index, the packages and `report()` are
  never there: clearing the cache changes no answer and no `revision()`. Sizes, sharing and why there is
  no `reload()`: [docs/cache.md](docs/cache.md).
- **The manager is a step of `system()`.** An application that builds one context for several libraries
  (`system()` of `@atomic-ehr/core`) adds the manager with
  `.use(provideCanonicals({ packages, workingDir }), closeCanonicals)`: it is made over `ctx.cache`,
  initialized when the step returns and destroyed when the system is closed. The step takes the options
  of `CanonicalManager` without `cache`.
- **One change at a time, and readers wait.** `init`, `destroy`, `flushCache`, a package added and a
  package fetched run one after another; a question asked meanwhile waits and is answered from the new
  index — it does not fail with `NOT_INITIALIZED`.
- **A package named by something that moves is asked once.** An address (`https://…/pkg.tgz`) is
  downloaded by the manager itself, checked to be a package and kept as an archive
  (`<workingDir>/archives/<sha256>.tgz`): from there on it is an archive like one added from a file — in
  the cache key by its bytes, installed from the kept copy. A tag of the registry — `name`, `name@latest`,
  anything after the `@` that does not begin with a digit (`name@v1.0.0` is the version 1.0.0, as the
  installers take it) — is asked of the registry (`dist-tags`) before the key is computed: the key holds
  the version the tag pointed at, and that version is what is installed. A tag is one however it is
  written: `name` and `name@latest` in one list are the same version. Each answer is written down in a
  file of its own under `<workingDir>/moving/`, so a later manager over the same directory builds the
  same list without the network, and managers that ask at the same time do not write over each other. They are asked again when the package is named again —
  `addPackages` with the same name or address, `addLocalPackage` for its `dependencies`, `fcm init <package>`
  — and after `flushCache()`; with `dropCache` nothing written down is read. What is new then is another
  package set and a new `revision()`; what is the same builds nothing.
- **Two things the manager cannot see.** The installed files are read at each `read`, and the copies it
  keeps (`<workingDir>/archives`, `<workingDir>/locals`) are taken as unchanged between the check of their
  hash and the install: do not change any of them by hand under a manager that is running or building —
  adding the same package again builds nothing; `flushCache()` and `init()` install them again. A `patches` handler must give the same result for the same input: one
  that depends on a clock or on outside state changes answers without a new revision.

A manager in memory never changes (`0`). A resolver made by `createResolver` is `0` unless it is given
its own `revision`; `createXverResolver` grows on `flushCache`. A chain (`resources`, `resolvers`,
`chainManagers`) grows when any of its managers does, and when the chain itself forgets the reference
ids it handed out (`destroy`, `flushCache`). `chainManagers` refuses a manager without `revision()`
(`INVALID_CONFIG`). A `revision` of your own is a counter — a whole number, 0 or more, that never goes
back: a chain adds the numbers up and throws `INVALID_CONFIG` for one that is not (a fraction, `NaN`, a
negative) or for a sum past the exact integers.

### A manager in memory: `createMemoryManager(config)`

The same interface over resources you already hold — for tests, and for callers that need
no disk and no network. It chooses an entry for a url exactly as `CanonicalManager` does
(`package` and `version` filter; then [Which entry answers](#which-entry-answers); `choice` is
taken beside `packages`, and `report()` says the same things), and throws the same `FcmError` codes (`NOT_FOUND`, `NO_MATCH`,
`INVALID_REFERENCE`, `PACKAGE_NOT_FOUND`). Installing (`addPackages`, `addTgzPackage`,
`addLocalPackage`) is `NOT_SUPPORTED`; a resource without `resourceType` is `INVALID_CONFIG`
when the manager is created. `read` and `resolve` give a copy.

```typescript
import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';

const manager = createMemoryManager({
    packages: [
        {
            name: 'my.ig',
            version: '1.0.0',
            dependencies: { 'hl7.fhir.r4.core': '4.0.1' },
            resources: [myProfile, myExtension],
        },
    ],
});
await manager.init(); // nothing to install; returns the packages

const profile = await manager.resolve('http://example.org/StructureDefinition/my-patient');
const entry = await manager.resolveEntry('http://example.org/StructureDefinition/my-patient');
// entry.package → { name: 'my.ig', version: '1.0.0' }
```

Resources without a package of their own can be given directly — a list, or a `Map` keyed by
canonical url (a resource without `url` takes its key; a different `url` is `INVALID_CONFIG`).
They are held as one package, `MEMORY_PACKAGE` (`#memory@0`):

```typescript
import { createMemoryManager } from '@atomic-ehr/fhir-canonical-manager';

const manager = createMemoryManager([myProfile, myExtension]);
// or: createMemoryManager(new Map([[myProfile.url, myProfile]]))
```

### Resources in memory beside the installed packages: `resources`

`CanonicalManager({ packages, workingDir, resources })` keeps `resources` (a list or a `Map`, as
above) in memory as the package `#memory@0`, looked in first: a url they have is answered
from them; a url they do not have — or a question that names another package, or a version
they do not hold — goes on to the installed packages. An error of the installed packages is
thrown as it is. `searchEntries`, `search`, `smartSearch`, `packages` and
`getSearchParametersForResource` see both. As with the installed packages, nothing is
answered before `init()` (`NOT_INITIALIZED`). Every memory manager names its entries in a
reference-id space of its own, so layers never mix up their resources. The same over any
manager: `withMemoryResources(manager, resources)`.

```typescript
const manager = CanonicalManager({
    packages: ['hl7.fhir.r4.core@4.0.1'],
    workingDir: '.fhir',
    resources: [myProfile],            // or new Map([[myProfile.url, myProfile]])
});
await manager.init();
await manager.resolve(myProfile.url);                                   // from memory
await manager.resolve('http://hl7.org/fhir/StructureDefinition/Patient'); // from the core package
```

### Your own resolvers in the chain: `resolvers`, `createResolver`, `chainManagers`

A manager is a chain asked in order: the `resources` in memory, then `resolvers` (in the order
given), then the installed packages. A url one of them does not have (`NOT_FOUND`,
`NO_MATCH`) goes on to the next; any other error is that resolver's answer and is thrown —
the next one is not asked. A resource is read from the resolver that gave its reference id
(when two resolvers use the same id for different resources, the chain gives the second one
an id of its own, `chain-<layer>/<id>`); searches, `packages` and search parameters see all
of them, in the order of the chain. A `read` of an id a resolver did not give should throw
`INVALID_REFERENCE`, so the chain can ask the next one. Installing packages
goes to the installed packages.

A resolver of your own is any `CanonicalManager`; `createResolver` makes one from two
functions — where a url is, and the resource behind it (plus, if you want it searched,
`searchEntries`; and, if its answers change, `revision` — a number that grows when they do,
see `revision()`):

```typescript
import { CanonicalManager, createResolver, FcmError } from '@atomic-ehr/fhir-canonical-manager';

const fshProject = createResolver({
    resolveEntry: async (url) => {
        const sd = compiled.get(url);
        if (!sd) throw new FcmError('NOT_FOUND', `Cannot resolve canonical URL: ${url}`);
        return { id: `fsh/${url}`, resourceType: 'StructureDefinition', indexVersion: 1, url, version: sd.version };
    },
    read: async (ref) => {
        const sd = ref.id.startsWith('fsh/') ? compiled.get(ref.id.slice('fsh/'.length)) : undefined;
        // An id it did not give: say so, and the chain asks the next resolver.
        if (!sd) throw new FcmError('INVALID_REFERENCE', `Invalid reference ID: ${ref.id}`);
        return sd;
    },
});

const manager = CanonicalManager({
    packages: ['hl7.fhir.r4.core@4.0.1'],
    workingDir: '.fhir',
    resolvers: [fshProject],
});
await manager.init();
```

`chainManagers(a, b, …)` builds the same chain over managers you already have;
`withMemoryResources(manager, resources)` is `chainManagers(createMemoryManager(resources), manager)`.

### Cross-version extensions: `createXverResolver`

An element of another FHIR version is carried as an extension with the address
`http://hl7.org/fhir/<X.Y>/StructureDefinition/extension-<path>`
(`http://hl7.org/fhir/5.0/StructureDefinition/extension-Patient.contact.relationship`). No package holds
their definitions: the Java validator builds them from the path tables of the package
`hl7.fhir.xver-extensions#0.1.0` (`other/xver-paths-<X.Y>.json`). `createXverResolver` does the same and
is a resolver for `resolvers`: a url it answers is an ordinary StructureDefinition of an extension.

```typescript
import { CanonicalManager, createXverResolver, xverTargetTypesOf } from '@atomic-ehr/fhir-canonical-manager';

let manager: ReturnType<typeof CanonicalManager>;
const xver = createXverResolver({
    // the folder of the tables — `other/` of the installed hl7.fhir.xver-extensions — or { "5.0": table, … }
    tables: '/path/to/hl7.fhir.xver-extensions#0.1.0/package/other',
    fhirVersion: '4.0.1',                           // the version of the definitions it builds
    targetTypes: xverTargetTypesOf(() => manager),  // which names are types / resources in 4.0.1
});
manager = CanonicalManager({ packages: ['hl7.fhir.r4.core@4.0.1'], workingDir: '.fhir', resolvers: [xver] });
await manager.init();
```

What it builds, as the Java validator (XVerExtensionManagerOld) does:

- `context` — the parent element (`Patient.contact` for `Patient.contact.relationship`);
- an element with `types` — `value[x]` (min 1) with those types, one per code (`canonical`, `url` and `uri`
  that become `uri` are one type), `extension` max 0; reference targets (`Reference(Patient,RelatedPerson)`,
  `Any` → `Resource`, renamed by `types` too) that are resources of the target version. A target that is not
  is left out and said in `report()` (`kind: "xver-target-unmatched"`, the url, the type, the target); when
  none of the named targets is left (`ArtifactAssessment.citeAs[x]` of 5.0: `Reference(Citation)` for R4), the
  type is left out too (`target: "*"`) — it never becomes a reference to anything;
- an element with `elements` — a sub-extension slice per child the table knows (recursively), `value[x]` max 0;
- an element with `ref` — the content of the element it names (`#ClaimResponse.item.adjudication`; in the 1.0
  tables a name: beside the element, in its ancestors, else the one element of the resource of that name); an
  element met again inside itself (`Composition.section.section`) has only its url fixed;
- `modifier: true` — `isModifier` on the root (it belongs in `modifierExtension`).

`%5Bx%5D` in the url is read as `[x]`, in any case.

A miss is `NOT_FOUND` and the chain goes on: a url not of that form, a version without a table
(Java: BadVersion), a path not in the table (Unknown), a path listed without types or elements — not changed
across versions (Invalid). A validator then reports the extension as unknown. The definitions are of
`fhirVersion` and of `package`: a url it has, asked for in another version or package, is `NO_MATCH` (and
`searchEntries` gives nothing), so the chain goes on to one that has it. What `read` / `resolve` give is a
copy. A table that could not be read is read again on the next question; `flushCache()` reads the tables and
builds the definitions again. `destroy()` forgets what the resolver kept — call it on a resolver you are done
with, so that nothing of it stays in a cache it shares (`cache`, docs/cache.md).

Types. A `!` before a name in the tables means "existed in R4"; it is taken off (Java 7.0.10 keeps it, so it
does not check such a type and does not recognise such children — a known difference). Names are renamed
by the table `types` — `[{ from, to, fromVersion?, toVersion? }]`, default `DEFAULT_XVER_TYPES` (Java's
`canonical`, `url` → `uri` for R3 / R2, `uuid` → `id` for R2, plus `SimpleQuantity` → `Quantity`); a table
of your own replaces it whole, `[]` renames nothing. A type that is in neither the target version nor the
table (`CodeableReference` for R4) is not guessed: it is left out of `value[x]` (no type left — `value[x]`
max 0) and `report()` says so (`kind: "xver-type-unmatched"`, the url, the type, the reason).

`xverTargetTypesOf(manager)` looks a name up with `searchEntries` — only what is installed, a name not there
starts no `resolveMissing` — and takes the `kind` of the resource it reads. The resolver keeps the answers until
`flushCache()`; a name that is not there is asked again next time. A definition, once built, is kept as it is until
`flushCache()` — one built while a type was not there keeps that type left out (a type that is never there, as
`CodeableReference` for R4, is not looked up again on every question). After installing or changing packages
that `targetTypes` reads, call `flushCache()`.

Options `url` (the address pattern, default `DEFAULT_XVER_URL`), `tableFile` (default
`DEFAULT_XVER_TABLE_FILE`, `xver-paths-<X.Y>.json`), `package` (named in the entries it gives) and `cache`
(where the tables, the type kinds and the definitions are kept — the cache an application shares, default
one of the resolver's own; [docs/cache.md](docs/cache.md)) are optional. It reads only the tables it is
given and goes to no network.

## CLI Reference

The `fcm` command-line interface provides comprehensive FHIR resource management capabilities.

### Command Overview

| Command | Description |
|---------|-------------|
| `fcm init [packages...]` | Initialize FHIR packages in current directory |
| `fcm list [package]` | List packages or resources |
| `fcm search [terms...]` | Search resources with advanced filtering |
| `fcm resolve <url>` | Get a resource by canonical URL |
| `fcm searchparam <resourceType>` | Display search parameters for a resource type |
| `fcm prune` | Remove from `.fcm/` what the configured packages no longer use |

### Global Options

- `--help`, `-h` - Show help information
- `--version`, `-v` - Show version number
- `--json` - Output results as JSON (available for list, search, resolve)

### Search Options

| Option | Description | Example |
|--------|-------------|---------|
| `-sd` | Filter to StructureDefinitions | `fcm search -sd` |
| `-cs` | Filter to CodeSystems | `fcm search -cs` |
| `-vs` | Filter to ValueSets | `fcm search -vs` |
| `-t <type>` | Filter by type field | `fcm search -t Extension` |
| `-k <kind>` | Filter by kind field | `fcm search -k resource` |
| `--type <resourceType>` | Filter by resourceType | `fcm search --type ValueSet` |
| `--package <name>` | Filter by package | `fcm search --package hl7.fhir.us.core` |

### Prefix Search

The search command supports intelligent prefix matching. When you provide multiple space-separated terms, each term is matched as a prefix against URL components:

```bash
# Search for "str" AND "def" AND "pat" as prefixes
fcm search str def pat

# This matches URLs like:
# - http://hl7.org/fhir/StructureDefinition/Patient
# - http://hl7.org/fhir/StructureDefinition/PatientContact
```

### Filter Combinations

Filters can be combined for precise searching:

```bash
# Find all Extension complex types
fcm search -t Extension -k complex-type

# Find Patient-related Extensions
fcm search -sd pat -t Extension

# Find all primitive types in US Core
fcm search -k primitive-type --package hl7.fhir.us.core
```

### Output Formats

**Default (Single-line):**
```
http://hl7.org/fhir/StructureDefinition/Patient, {"resourceType":"StructureDefinition","kind":"resource","type":"Patient"}
```

**JSON Format:**
```bash
fcm search Patient --json
```

Returns full IndexEntry objects as JSON array.

## Directory Structure

After initialization, the working directory (`Config.workingDir`; for the CLI — `.fcm/` in the
project) contains:

```
workingDir/
├── <cache key>/              # one per list of packages and settings (a sha256)
│   ├── index.json            # the index, kept for a fast start
│   └── node/                 # where the package manager installs
│       ├── package.json
│       └── node_modules/
│           └── hl7.fhir.r4.core/
│               ├── package.json
│               ├── .index.json   # FHIR resource index
│               └── *.json        # FHIR resources
├── archives/<sha256>.tgz     # the bytes of every archive that was added
├── locals/<sha256>/          # the files of every local folder that was added
├── resolve-missing/*.tgz     # the archives `resolveMissing` fetched
├── moving/*.json             # what an address served and what a tag pointed at, a file an answer
└── README.md                 # the cache folders and their packages, written by the manager
```

A folder is kept for every list of packages the directory ever had, and a copy for every archive and
local folder ever added: `prune()` (`fcm prune`) removes what the manager no longer names. The folders
named by 64 hex characters and `archives/`, `locals/`, `resolve-missing/` are the manager's: do not keep
files of your own in them. A relative `workingDir` is resolved when the manager is made.

The working directory belongs to the manager: it writes a `README.md` there. Do not point
`workingDir` at the root of a project.

Nothing is installed into `node_modules` of your project, and none of these folders is edited by
hand: `flushCache()` and `init()` rebuild them.

## Cache Format

The cache is stored as a JSON file with the following structure:

```typescript
{
  entries: {
    "http://hl7.org/fhir/StructureDefinition/Patient": [
      {
        id: "hash-based-id",
        resourceType: "StructureDefinition",
        url: "http://hl7.org/fhir/StructureDefinition/Patient",
        version: "4.0.1",
        kind: "resource",
        type: "Patient",
        package: { name: "hl7.fhir.r4.core", version: "4.0.1" }
      }
    ]
  },
  packages: {
    "hl7.fhir.r4.core": {
      id: { name: "hl7.fhir.r4.core", version: "4.0.1" },
      path: "/path/to/node_modules/hl7.fhir.r4.core",
      canonical: "http://hl7.org/fhir",
      fhirVersions: ["4.0.1"]
    }
  },
  references: {
    "hash-based-id": {
      packageName: "hl7.fhir.r4.core",
      packageVersion: "4.0.1",
      filePath: "/path/to/resource.json",
      resourceType: "StructureDefinition",
      url: "http://hl7.org/fhir/StructureDefinition/Patient",
      version: "4.0.1"
    }
  }
}
```

## Advanced Usage

### Working with Multiple Packages

```typescript
const manager = CanonicalManager({
    packages: [
        "hl7.fhir.r4.core",
        "hl7.fhir.us.core@5.0.1",
        "hl7.fhir.us.davinci-drug-formulary"
    ],
    workingDir: "./fhir-packages"
});

await manager.init();

// Search across all packages
const allValueSets = await manager.search({ type: 'ValueSet' });

// Search in specific package
const usCoreProfiles = await manager.search({
    type: 'StructureDefinition',
    package: { name: 'hl7.fhir.us.core', version: '5.0.1' }
});
```

### Custom Registry Configuration

```typescript
// Use the default FHIR package registry
const manager = CanonicalManager({
    packages: ["hl7.fhir.r4.core"],
    workingDir: "./fhir-packages",
    registry: "https://fs.get-ig.org/pkgs/"
});

// Use a custom NPM registry
const manager = CanonicalManager({
    packages: ["hl7.fhir.r4.core"],
    workingDir: "./fhir-packages",
    registry: "https://my-private-registry.com"
});
```

### Building a FHIR Validator

```typescript
async function validateResource(resource: any, manager: CanonicalManager) {
    // Get the profile URL from the resource
    const profileUrl = resource.meta?.profile?.[0];
    if (!profileUrl) {
        throw new Error('No profile specified');
    }

    // Resolve the StructureDefinition
    const profile = await manager.resolve(profileUrl);

    // Validate resource against profile
    // ... validation logic ...
}
```

### Analyzing Package Dependencies

```typescript
async function analyzeValueSetDependencies(manager: CanonicalManager) {
    // Get all ValueSets
    const valueSets = await manager.search({ type: 'ValueSet' });

    const dependencies = new Map<string, Set<string>>();

    for (const vs of valueSets) {
        const vsPackage = vs.package?.name || 'unknown';

        // Check compose.include for external code systems
        if (vs.compose?.include) {
            for (const include of vs.compose.include) {
                if (include.system) {
                    try {
                        const cs = await manager.resolve(include.system);
                        const csPackage = cs.package?.name || 'unknown';

                        if (csPackage !== vsPackage) {
                            if (!dependencies.has(vsPackage)) {
                                dependencies.set(vsPackage, new Set());
                            }
                            dependencies.get(vsPackage)!.add(csPackage);
                        }
                    } catch {
                        // External code system not in our packages
                    }
                }
            }
        }
    }

    return dependencies;
}
```

## Performance Considerations

### Startup Performance

- **First run**: Slower due to package installation and index building
- **Subsequent runs**: Fast startup by loading from disk cache
- **Cache invalidation**: `flushCache()` forgets the records on disk; the next `init()` installs and
  builds again

### Memory Usage

- All index entries are kept in memory for fast lookup
- Resource content is loaded on-demand
- For large package sets, consider memory requirements

### Best Practices

1. **Reuse manager instances**: Create once, use many times
2. **Use `searchEntries()` for metadata**: Faster than `search()` when you don't need full resources
3. **Specify package constraints**: Faster resolution when package is known
4. **Cache working directory**: Share between application instances

## Error Handling

The manager throws errors for:
- Not initialized: Call `init()` before other methods
- Resource not found: Canonical URL doesn't exist
- Invalid reference: Reference ID is invalid
- Package installation failures: Network or registry issues

```typescript
try {
    const resource = await manager.resolve('http://invalid.url/Resource');
} catch (error) {
    console.error('Failed to resolve:', error.message);
}
```

## TypeScript Types

```typescript
interface Reference {
    id: string;              // The manager's name for an entry — opaque, not the FHIR id
    resourceType: string;    // FHIR resource type
}

interface PackageId {
    name: string;           // Package name
    version: string;        // Package version
}

interface IndexEntry extends Reference {
    indexVersion: number;   // Index format version
    kind?: string;         // resource, datatype, primitive, etc.
    url?: string;          // Canonical URL
    type?: string;         // Specific type (e.g., "Patient")
    version?: string;      // Resource version
    package?: PackageId;   // Source package
}

interface Resource {
    resourceType: string;  // FHIR resource type
    id?: string;           // The id of the FHIR resource, as its file says it — or none
    url?: string;          // Canonical URL
    version?: string;      // Resource version
    [key: string]: any;    // Other FHIR properties
}

interface SourceContext {
    id?: string;
    package?: PackageId;
    url?: string;
    path?: string;
}
```

## Development

To install dependencies:

```bash
bun install
```

To run tests:

```bash
bun test
```

To run the example:

```bash
bun run example.ts
```

### Project Structure

```
fhir-canonical-manager/
├── src/
│   ├── index.ts          # Core library implementation
│   ├── compat.ts         # Bun/Node.js compatibility layer
│   └── cli/              # CLI implementation
│       ├── index.ts      # CLI entry point
│       ├── init.ts       # Init command
│       ├── list.ts       # List command
│       ├── search.ts     # Search command
│       └── resolve.ts    # Resolve command
├── test/
│   ├── index.test.ts     # Core library tests
│   ├── cli.test.ts       # CLI unit tests
│   └── cli-integration.test.ts # CLI integration tests
├── dist/                 # Compiled output (generated)
├── example.ts            # Usage example
├── package.json
├── tsconfig.json
└── README.md
```

## Requirements

- Node.js 18+ or Bun 1.0+
- TypeScript 5.0+
- Network access for package installation

## License

MIT

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

### Development Guidelines

1. All code in single file: `src/index.ts`
2. Functional programming style
3. No external dependencies except Node.js built-ins
4. Comprehensive tests in `test/index.test.ts`
5. Update README.md with API changes
