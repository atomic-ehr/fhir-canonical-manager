# Changelog

## Unreleased

- `revision(): number` on every manager (FHIR-112): a number that grows each time what the manager answers
  may have changed — the index built (`init`, a package added, a package fetched by `resolveMissing`) or
  dropped (`destroy`, `flushCache`). It never goes back and a question changes nothing. For who keeps what is
  computed from an answer: keep it under the revision read before the question. A manager in memory is `0`;
  `createResolver` takes an optional `revision` (default `0`); `createXverResolver` grows on `flushCache`; a
  chain grows when any of its managers does and when it forgets its reference ids.
- What the revision stands on (review of `revision()`): an answer changes only when the number does.
  - Answers are copies: `resolveEntry`, `searchEntries`, `packages`, `packageJson` and
    `getSearchParametersForResource` no longer hand out the entries, arrays and manifests of the index
    (`(await m.searchEntries({ url })).pop()` used to remove the entry from the index). A manager in memory
    copies the resources it is given.
  - The index is built aside and put in place in one step: a build that fails leaves no half of itself for
    the next one to add to.
  - `addPackages`, `addTgzPackage` and `addLocalPackage` run one at a time, in the queue `resolveMissing`
    uses; a question asked meanwhile waits and is answered from the new index instead of failing with
    `NOT_INITIALIZED`. A package that fails to be added is taken back — the manager is built again over the
    packages it had.
  - Search parameters read while the index was dropped are not kept for the next index.
  - A chain throws `INVALID_CONFIG` for a revision that is not a whole number, 0 or more, and for a sum past
    the exact integers.
- **Breaking for a manager written by hand**: `CanonicalManager` has one more method, and `chainManagers`
  refuses a manager without it (`INVALID_CONFIG`, naming its place in the chain). Managers made by this
  package (`CanonicalManager`, `createMemoryManager`, `createResolver`, `createXverResolver`) have it.

## 0.0.37

- `createXverResolver` (FHIR-83): a resolver for `Config.resolvers` that builds the StructureDefinition of a
  cross-version extension (`http://hl7.org/fhir/<X.Y>/StructureDefinition/extension-<path>`) from the path
  tables of `hl7.fhir.xver-extensions` (`other/xver-paths-<X.Y>.json`), as the Java validator does. The tables,
  the target FHIR version and its types (`xverTargetTypesOf`) are given by the caller; type names between
  versions are an explicit table (`types`, default `DEFAULT_XVER_TYPES`). A `!` in the tables is taken off. A
  type with no pair is left out and reported (`report()`, `kind: "xver-type-unmatched"`). No network. A reference
  target not in the target version is reported (`kind: "xver-target-unmatched"`); when no named target is
  left the type is left out, never widened to any resource. Types that become one code are one type. `ref`
  entries are built from the element they name. A url asked for in another version or package is `NO_MATCH`;
  `searchEntries` filters by version and package. `read` gives a copy; a table that failed is read again;
  `flushCache()` drops tables, type kinds and definitions. `%5Bx%5D` in any case. `xverTargetTypesOf` searches
  only what is installed (no `resolveMissing`) and takes `kind` from the resource; the resolver keeps its answers
  until `flushCache()`, a miss is asked again. Two targets of one reference that become one are said once.
