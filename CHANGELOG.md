# Changelog

## Unreleased

- `createXverResolver` (FHIR-83): a resolver for `Config.resolvers` that builds the StructureDefinition of a
  cross-version extension (`http://hl7.org/fhir/<X.Y>/StructureDefinition/extension-<path>`) from the path
  tables of `hl7.fhir.xver-extensions` (`other/xver-paths-<X.Y>.json`), as the Java validator does. The tables,
  the target FHIR version and its types (`xverTargetTypesOf`) are given by the caller; type names between
  versions are an explicit table (`types`, default `DEFAULT_XVER_TYPES`). A `!` in the tables is taken off. A
  type with no pair is left out and reported (`report()`, `kind: "xver-type-unmatched"`). No network.
