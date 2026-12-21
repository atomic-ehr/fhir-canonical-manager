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
  - `init`, `destroy`, `flushCache`, `addPackages`, `addTgzPackage` and `addLocalPackage` run one at a
    time, in the queue `resolveMissing` uses; a question asked meanwhile waits and is answered from the new
    index instead of failing with `NOT_INITIALIZED`.
  - A package that fails to be added changes nothing: the new index is built beside the one in place, in
    the folder of the new list of packages, and the one in place — its files, its report, its revision —
    stays. Before, the package was installed into the folder of the index in place, and a manager that was
    ready could be left not initialized (`addTgzPackage` of an archive a patch rejects; `addLocalPackage`
    of a folder whose `package.json` broke).
  - `addTgzPackage` reads the name and version from the archive (`package/package.json`) instead of
    installing it to find out; an archive without them is `INSTALL_FAILED`. The bytes of an archive are
    part of the cache key: one replaced under the same path and added again is indexed again.
  - The bytes of an archive added are kept in `<workingDir>/archives/<sha256>.tgz`, and a build installs that
    copy: before, every build installed from the path, so an archive replaced there (and refused, or not
    added again) reached the files of the index in place under the old cache key — answers changed with
    the same revision. A path to an archive in `packages` is treated the same way, and `addPackages` of
    that path reads the archive again (before, a path already in the list was skipped: the old resource
    and the old revision).
  - A local folder is copied into `<workingDir>/locals/<sha256>` and that copy is what is hashed and
    installed: before, the folder was hashed, then installed later from the path — files edited in between
    were indexed under the key of the old ones, and a later manager over the same working directory got
    them for the old folder.
  - A dependency of a local package that is a path is refused (`INVALID_PACKAGE_REF`): it was installed
    from the path with nothing kept and nothing in the key.
  - A working directory whose name has a space (or another character a package reference may not have)
    installs archives again: the copy kept is named to the installer by its path from the install folder.
  - A change whose list of packages and bytes are those of the index in place builds nothing (the same
    folder or archive added twice): nothing is installed over the files that index reads.
  - `dropCache: true` removes the records on disk when a manager is built from nothing; under an index in
    place it only keeps the record of the new list from being loaded.
  - The ids `init()` and `addPackages()` answer are copies, in memory too.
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
