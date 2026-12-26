# Installing packages

`src/package.ts` is an internal module: the manager calls it when it is initialized and when a
package is added. Nothing of it is exported from the package entry (`src/index.ts`); it is
described here for those who read or change the code.

## `installPackages(packages, pwd, packageManager, registry, patching?): Promise<void>`

Installs the packages into `<pwd>/node_modules`, each with its dependencies.

```typescript
await installPackages(
  ["hl7.fhir.us.core@6.1.0"],
  "/project/.fcm/<cache key>",   // made if it is not there, with a minimal package.json
  "bun",                          // "bun" | "npm" — required
  "https://fs.get-ig.org/pkgs/",  // required: the manager gives its `registry` (DEFAULT_REGISTRY when none is configured)
  { patches, report },            // packageJson patches, applied before dependencies are read
);
```

| Argument | |
|----------|---|
| `packages` | References as the installer takes them: `name@version`, `name`, a path to an archive. The manager has already replaced an address by the archive it downloaded and a tag by its version ([cache.md](../cache.md)) |
| `pwd` | The directory the packages go under. The installer is started in it |
| `packageManager` | `"bun"` or `"npm"` (`PACKAGE_MANAGERS`) |
| `registry` | Given to the installer as `--registry=<address>` |
| `patching` | `packageJson` patches and where they report. A patched `dependencies` decides what is installed next |

One package is installed at a time (`bun add <ref>` / `npm add <ref>`), then its `package.json`
is read from `node_modules` and its dependencies are installed the same way: some registries do
not list dependencies in what they answer about a package. A version named in `packages` wins
over the version a dependency asks for. A package already installed in this call is not
installed again, so a circle of dependencies ends.

### Errors

| Code | When |
|------|------|
| `INVALID_PACKAGE_REF` | A reference that is not a name, a name with a version, an address or a path |
| `INSTALL_FAILED` | The installer ended with an error. `cause` is what it said, with every address written without user name, password and query |
| `PACKAGE_INVALID` | The `package.json` of an installed package cannot be read, or a patch failed on it |

Nothing is printed.

## `detectPackageManager(): "bun" | "npm" | undefined`

The first of `PACKAGE_MANAGERS` (`["bun", "npm"]`) whose `--version` starts; `undefined` when
neither does. The manager calls it when `Config.packageManager` is left out and fails with
`NO_PACKAGE_MANAGER` on `undefined`. A `packageManager` that is given and is not one of the two
is `INVALID_CONFIG`.

## How the installer is started

With a list of arguments and no shell (`execFile`), in `pwd`, with the environment of the
process — and without the user's own files (`~/.npmrc`, `~/.bunfig.toml`, the file
`userconfig` names), with its cache under `pwd`, and with `--ignore-scripts`: no script of a
package or of the `package.json` in `pwd` is run. What is set for each installer, what a
registry is told about who asks and what is not:
["Environment Variables" in cli-reference.md](../cli-reference.md#environment-variables);
why: [implementation.md](../implementation.md#security-considerations).

Its output is kept up to `INSTALLER_OUTPUT_LIMIT` (10 MB); more than that ends the install with
`INSTALL_FAILED`.

## `readPatchedPackageJson(packagePath, patches, report)`

The `package.json` of an installed package with the `packageJson` patches applied; `undefined`
when the file is not there. The scan applies the same patches again when the package is
indexed — a patch is a pure function of the manifest.
