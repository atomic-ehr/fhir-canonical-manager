# Changelog

## Unreleased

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
