# Changelog

Moving code from an older version: [docs/migrating-to-ctx.md](docs/migrating-to-ctx.md).

## Unreleased

- **Inside only: the manager is functions over one state, in twelve files by topic.**
  `createCanonicalManager` no longer holds its functions in a closure of 1200 lines: what a manager
  was given, what it holds and what changes is one object (`createManagerState(config)`), and each
  function takes it as its first argument. `src/manager/canonical.ts` is the entry and lists the
  files beside it (options, state, queue, archives, local packages, sources, build, lifecycle,
  answers, missing, packages). Nothing a caller sees is different: the exports and their types are
  the same, and so is what the manager does.

## 0.4.0

- **Breaking: what was deprecated is removed.** `CanonicalManager` and `ReferenceManager` are no
  longer functions: the manager is made with `createCanonicalManager(config)`, the reference
  manager with `createReferenceManager()`, and the two names are the types of what these return
  (`TCanonicalManager` and `ReferenceManagerType` are gone with them). The options
  `preprocessPackage` and `ignorePackageIndex` are gone: give `patches` (`packageJson` and
  `fhirResource` handlers) and `packageIndex` (`"regenerate"` where it was `true`, `"use"` where
  it was `false`). A manager given one of the two fails with `INVALID_CONFIG` and says what to
  give instead — an option of JavaScript code is not dropped without a word. The type
  `PreprocessContext` is gone. A `packageIndex` that is not `"use"`, `"recover"` or
  `"regenerate"` is `INVALID_CONFIG` when the manager is made (it was taken as `"use"` with a
  shipped index and as `"regenerate"` without one); left out it is the exported
  `DEFAULT_PACKAGE_INDEX`. The manager prints nothing about its options any more.

- **Breaking for a setup that relied on it: the installer no longer reads the user's files.**
  The installer (`bun add` / `npm add`) was started through a shell from one string, and only bun
  was kept from the user's configuration. With `packageManager: "npm"` every request to the
  registry the manager was given carried the token the user keeps for that host in `~/.npmrc`,
  and npm also asked that registry for its advisories and for a newer npm; bun read
  `~/.bunfig.toml` from `XDG_CONFIG_HOME`. Now both are started the same way, with a list of
  arguments and no shell, and neither reads `~/.npmrc`, `~/.bunfig.toml` or the file `userconfig`
  names (in either spelling of the variable — for npm it is a flag now, because the last
  spelling in the environment won). What an installer downloaded is kept under the working
  directory, whatever cache the environment names. Both are started with `--ignore-scripts`:
  npm ran the install scripts of a package it installed, so a package of a registry could run a
  command on the machine, and bun ran those of the `package.json` of the working directory (its
  flag also covers the dependencies on bun's list of trusted ones). npm is also started with
  `--no-audit --no-update-notifier`.

  What still reaches the installer is the environment of the process: a proxy, a certificate,
  and a token named there (`npm_config_//host/path/:_authToken` for npm, `NPM_CONFIG_TOKEN` for
  bun). That is where a token kept in `~/.npmrc` goes. npm's global configuration stays as it
  is (`<prefix>/etc/npmrc`, or whatever file `globalconfig` names in the environment) and may
  name who asks too: the manager does not close it. A user name and a password in the address
  of the registry (`https://user:password@host/…`) are sent as `Basic` by the manager, by bun
  and by npm, for the versions of a package and for its archive, to that host and no other —
  npm used to send them for the versions only, so a registry that closes its archives answered
  401. Two limits, in [docs/cli-reference.md](docs/cli-reference.md#environment-variables): the
  manager's own requests (a tag, an address) carry what the address holds and not a token of the
  environment, and `fcm init --registry` writes the address as given into `package.json`.

- **A `null` or a name that is not one is `INVALID_CONFIG`, for `packageIndex`, `choice` and
  `packageManager`.** The default is for an option left out. `packageIndex: null` and
  `choice: null` were taken as the default, and so was a `choice` that is a list;
  `packageManager: "yarn"` made a manager that failed
  with a `TypeError` at the first install. `PACKAGE_MANAGERS` (`src/package.ts`) lists the
  installers.

## 0.3.0

- The CLI has no test mode. Its commands asked `NODE_ENV === "test"` (two of them `BUN_TEST` too) in 14
  places and threw there instead of ending the process, so the tests ran a path no user runs. Now a
  command throws what went wrong, `run(args)` (`src/cli/run.ts`) prints one `Error: …` and returns the
  exit code, and only the entry ends the process. What a user sees is the same except: an error is one
  message (its hint lines follow in it), `fcm searchparam` without a resource type prints its usage,
  and `fcm resolve` says "Resource not found" only for `NOT_FOUND` — a version that is not loaded
  (`NO_MATCH`) is printed with its own message, as before. And `fcm constructor` (any name every
  object has: `toString`, `__proto__`) is an unknown command: it ended with 0 and printed nothing.

- **Breaking: `resolveMissing` without `allowCore` holds back every package of the FHIR specification.**
  One rule says which packages are the FHIR specification itself, and one which of them is the core
  (`isSpecificationPackage`, `isCorePackage` in `src/manager/package-spec.ts`); there were two patterns
  that did not agree. Two things change. `resolveMissing` without `allowCore` no longer installs
  `hl7.fhir.r<N>.examples`, `.corexml` or `.search`: only `core`, `expansions` and `elements` were held
  back, while `hl7.fhir.r4.examples` holds every definition of the core and the catalog names it for
  them — the core came in through it for one url. Every name of the shape `hl7.fhir.r<N>[b].<part>` is
  the specification's, a part it publishes later too. A url that was answered this way is now
  `NOT_FOUND`: add the package to `packages`, or set `allowCore: true`
  ([docs/migrating-to-ctx.md](docs/migrating-to-ctx.md)). And a package that depends on `hl7.fhir.r4b.core` is
  no longer warned about as having "no core dependency": the pattern of the scanner did not know `r4b`.
  The `kind` a catalog gives is not used: packages2.fhir.org calls `hl7.fhir.r5.core` an
  implementation guide and `hl7.fhir.r4b.examples` a core.

## 0.2.1

- A package named by an address (`https://…`) or by a tag of the registry (`name`, `name@latest`) is in
  the cache key by what it is, not by how it is named. The manager downloads an address itself, checks
  that it is a package and keeps it as an archive (`archives/<sha256>.tgz`); a tag is asked of the
  registry (`dist-tags`) and the version it points at is what the key holds and what is installed. Before,
  the key held the name: what an address served later, or a new `latest`, was not seen until the cache
  was flushed — and whether a second machine got the same packages depended on the day.
- Each answer is written down in a file of its own under `<workingDir>/moving/` and read by the next
  manager over the same directory: a warm start asks nothing of the network, and managers that ask at the
  same time do not lose each other's answers. A tag is one however it is written (`name` and
  `name@latest` get the same version); `name@v1.2.3` is a version, as the installers take it. They are asked again by `addPackages` with the
  same name or address, by `addLocalPackage` for its `dependencies`, by `fcm init <package>`, and after
  `flushCache()`. A new answer is a new package set and a new `revision()`.
- A tag the registry does not have is `INSTALL_FAILED` before anything is installed. A user and password
  in an address are sent as a header; no message names them or the query of the address.
- No error holds who asks any more: a reference that is not one is shown as given only when nothing in
  it could name who asks, by where it points when it is an address whole, and not at all otherwise; when
  a package manager or a download fails, the `cause` of `INSTALL_FAILED` is what it said with every
  address rewritten that way (before, it was the error of the child process, command line and registry
  password included); a registry or an address that is not a url is an error without a `cause`.
  `Config.registry` has to be an `http(s)` url (`INVALID_CONFIG`). The scheme of an address is taken in
  any case (`HTTP://…`).
- A registry with a query (`https://host/pkgs?token=…`) keeps it: the `/` goes to the end of the path,
  not of the whole url (before, the token got a `/` appended).
- `fcm init` prints a warning when the address it writes into `package.json` (`fcm.registry`, a package
  named by address) holds a user name, a password or a query.
- The installer is never given an address: a registry that the installer reached and the process cannot
  (`fetch`) no longer installs a package by address.

## 0.2.0

- `prune()`: removes from the working directory what the manager does not name — the cache folders of
  earlier package lists, and the kept copies of archives (`archives/`) and local folders (`locals/`),
  and the fetched archives (`resolve-missing/`), that its list no longer has — and returns the absolute
  paths it removed. A working directory keeps a folder with the installed packages for every list of
  packages it ever had, and nothing removed them before. The answers and `revision()` stay; the
  `README.md` of the directory no longer lists what was removed; a manager that is not initialized is
  `NOT_INITIALIZED`, a path that cannot be removed is `CACHE_FAILED` naming it. Nothing is removed
  without being asked for: the directory must be this manager's alone, another manager over it loses
  its files (`docs/cache.md`, "What stays on disk, and `prune()`"). A package of the list that lies
  inside one of these folders stays; a link in place of one of them is not followed.
- A relative `workingDir` is resolved when the manager is made: a process that changes its current
  folder afterwards builds, flushes and prunes in the same directory, not in another one of that name.
- `fcm prune` (`--json`): the same for `.fcm/` of a project, keeping what the packages of the `fcm`
  section stand on.
- **Breaking for a manager written by hand:** `CanonicalManager` has `prune(): Promise<string[]>`. One
  that keeps nothing on disk answers `[]`; `createResolver`, `createMemoryManager` and
  `createXverResolver` do, and `chainManagers` asks each of its managers.

## 0.1.2

- `provideCanonicals(config)` and `closeCanonicals`: the manager as a step of `system()` of
  `@atomic-ehr/core` — made over `ctx.cache`, initialized when the step returns, destroyed when the
  system is closed (`docs/cache.md`, "Sharing one cache"). A `cache` in its config is `INVALID_CONFIG`,
  and so is a context without a cache (the compiler says it in TypeScript; from plain JavaScript the
  step would otherwise make a cache of its own and share nothing). The options are taken when the step
  is made: what is written into the config object afterwards is not read.
- `docs/migrating-to-ctx.md`: what to change in code written against an older version — the id of a
  resource, a miss by its code, which entry answers, `revision()`, one cache, the manager as a step of
  `system()`. Its examples are compiled with the tests (`test/types/migration.types.ts`).
- A manager in memory names its entries by an id made when it is created, not by a counter kept in the
  module: nothing is kept by a module. Entry ids of `createMemoryManager` are opaque as before.

## 0.1.1

- **What a manager can compute again is kept in the cache of `@atomic-ehr/core`** (`docs/cache.md`).
  New option `Config.cache` (and `XverResolverConfig.cache`): the cache an application shares between
  its libraries (`createCache()`, re-exported here; fhirschema takes the same one). Left out — one of the
  manager's own; anything else given is `INVALID_CONFIG`. The four hand-made maps are gone: the lists of
  search parameters (`fcm.searchParameters`) and, for `createXverResolver`, the tables read, the type
  kinds and the definitions built (`fcm.xver.*`) are namespaces with a fixed size (exported constants
  `SEARCH_PARAMETERS_KEPT`, `XVER_TABLES_KEPT`, `XVER_TARGET_TYPES_KEPT`, `XVER_DEFINITIONS_KEPT`). Keys
  carry an id of the manager, so managers over one cache never read each other's values and a change
  forgets only its own. The index, the packages and `report()` are state and are never in the cache.
- The same list of search parameters asked twice at once is read once (it was read twice).
- `@atomic-ehr/core` 0.2.0 is a dependency (it has none of its own).
- No `reload()`: adding a package again, or `flushCache()` then `init()`, already are whole changes a
  reader waits for (`docs/cache.md`, "Reading the packages again").
- A manager is the `Canonicals` port of `@atomic-ehr/core` (checked by a test).

After review:

- `resolve`, `search` and `getSearchParametersForResource` answer from one index, whole. A package
  replaced while one of them was being answered could give `INVALID_REFERENCE` (entries of the old
  index read from the new one); now who asked gets the answer of the index that was, and the next
  question gets the new one. When `flushCache()` removed the files of that index under the question,
  the question is asked again of the index in place (docs/cache.md, "An answer is of one index").
  The same holds for the choice itself: with `choice.several: "errorIfDifferent"` the candidates are
  read to be compared, and `resolveEntry` / `resolve` asked during a flush were `READ_FAILED`.
- `createXverResolver().destroy()` forgets what the resolver kept (it was a no-op): nothing of a
  resolver that is done stays in a cache it shares.
- `cache` must have `namespace`, `clear` and `stats` — an object with only `namespace` is
  `INVALID_CONFIG`, not a `TypeError` later.

## 0.1.0

Hard-coded and silent behaviour removed (FHIR-110). **Breaking** where a wrong input used to be guessed at.

- **Which entry answers a url is the rule of the HL7 guidance** (`docs/pinning.md`; README, "Which entry
  answers") — **answers change**. Before: without a context the first entry of the index (the order of
  the disk), with one the first dependency found breadth first — the nearest, whatever it held. Now: the
  package of the reference, else every package it depends on, else everything loaded, and among those the
  most recent version of the *resource* (its own `version`, or the version of its package; semver, dates,
  else alphabetically — one scheme for the set). With the core package and the extensions pack both
  loaded, an extension both define is the one of the pack (5.x), not the core's (4.0.1); `{ version }`
  asks for the other. `version` matches a resource without one by the version of its package.
  - The same version of a url in two packages: the package named first in the list answers, and
    `report()` says `same-version`.
  - New `Config.choice` (also `createMemoryManager({ choice })`): `outsideContext: "loaded" | "error"` —
    a url the package of the reference does not depend on is answered from what is loaded with an
    `outside-context` entry in `report()`, or is `OUTSIDE_CONTEXT`; `several: "newest" | "error" |
    "errorIfDifferent"` — more than one candidate is answered by the most recent, or is `AMBIGUOUS`
    (always, or only when they are not the same resource). Both codes are new and are not misses.
  - `resolveMissing` ranks catalog candidates by every package the context depends on, each in the
    version named — not by the first version of a name met ("the nearest pin"); a url that is loaded
    outside the context is answered from what is loaded and is not looked for in the catalog.
  - `createMemoryManager` reports (`report()` used to be empty).

- A package reference is `name`, `name@version`, an address or a path, and nothing else is guessed:
  `name@` used to mean the latest, `name#version` a package of that very name, and a dependency of a local
  package that did not parse was left out without a word. Each is `INVALID_PACKAGE_REF` now, said before
  anything is installed — for `Config.packages`, `addPackages` and `LocalPackageConfig.dependencies`.
- An index that is there and cannot be read is `IO_FAILED`, not "a corrupt index": before, any failure to
  read `.index.json` (permissions, a folder under its name) was taken for an unparseable index and the
  package was loaded with what a directory scan found, or with nothing.
- The index of the `examples` folder follows `packageIndex` like the index of the package: its result used
  to be thrown away — a corrupt one loaded a part of the examples with no warning, and `"recover"` did not
  recover it.
- The record on disk is the record of its settings: the registry (without user name and password),
  `packageIndex` and `skipLocalDependencyInstall` are part of the cache key — the same packages under
  another registry used to read the record of the first. The order of the list is part of the key too (it
  was sorted away). Records written by earlier versions are not read; they are rebuilt.
- A record is read only beside the lock file it was written with. Before, a missing lock file on either
  side counted as a match, so a record survived the removal of its lock file.
- Packages are indexed in the order of their names. Before, in the order the disk listed `node_modules` —
  which package answered a url two packages share depended on the file system.
- `flushCache()` forgets what `resolveMissing` remembered as absent: the next question asks the catalog
  again. `maxInstalls` is not given back.

- **A resource read has its own `id`** — **breaking**. `read`, `resolve` and `search` used to write
  the id of the index entry over the `id` of the resource (and the entry's `resourceType` over the
  file's); the FHIR id was lost. Now the answer is the resource its package holds, patches applied:
  `resource.id` is what the file says, or nothing; `entry.id` stays the manager's opaque name for
  the entry and is what `read` takes. `Resource` no longer extends `Reference` (`id` is optional).
  A file that is another kind of resource than the index says is `READ_FAILED`. The same for
  `createMemoryManager`: a resource is answered as it was given.
- **After review of the two commits above** (cgnq):
  - The version of a resource is read from its file when the `.index.json` of its package does not
    say it — before, such a resource took the version of its package, so `url|<its real version>`
    was `NO_MATCH` and `url|<package version>` answered with it.
  - Whether a dependency is there is asked of the packages, not of the candidates: a dependency that
    is held and has no such url no longer lets another version of it answer (and
    `outsideContext: "error"` no longer passes it). Two versions of one package are each walked by
    their own manifest.
  - `Config.resources` (the resources in memory of a manager) choose by `Config.choice` too.
  - One context is one `outside-context` entry of `report()`, however its fields are ordered; an
    entry is said in the index the choice was made over.
  - A package without an index and the index written for a local folder list their files by name —
    not in the order of the disk. The dependencies of a local package are in the cache key in the
    order they are installed in.
  - The query and fragment of a registry address are not in the cache key; a failed install is
    `INSTALL_FAILED` with its `cause`, and the command (with the registry address) is neither in
    the message nor printed.
  - A package reference: a scope may have dots (`@my.org/pkg`), a version build metadata
    (`1.0.0+build.5`); a range (`name@^1`) is refused by name. Versions with numbers longer than a
    double are compared exactly.
- **After the second review** (cgnq):
  - A file the index lists without a version and that cannot be read is an error of the build
    (`IO_FAILED`) — before, it silently took the version of its package, and that was kept in the
    cache. One that is not JSON has no version, stays listed, and is said in `report()`
    (`kind: "skipped"`).
  - A package or a url named like something every object has (`constructor`, `__proto__`,
    `toString`) is a name like any other — asking in its context no longer throws a `TypeError`.
  - What a patch of a resource says goes to the report of the index the resource was read from.
- **The CLI says what went wrong** — **breaking** for `fcm init`:
  - `fcm init` installs through the manager — the same way a program gets its packages (`registry`,
    `packageManager`), into the folder of the manager. Before, it also ran `npm install <package>`
    as a shell line in the project — a second install, whatever the package manager, with the
    package name unescaped. Nothing is added to `node_modules` or `dependencies` of the project now.
  - `package.json` is written only when the packages installed. One that is there and is not JSON
    (or cannot be read) is an error — before, it was taken for "none" and a new one was written
    over it. This holds for every command.
  - The list keeps the order of the file; what is new comes after.
  - `fcm resolve` says "not found" only for a url that is not there; any other error (a file that
    cannot be read, an ambiguous question) is printed with its own message.
  - `fcm --version` is the version of the package; a package.json of fcm that cannot be read is an
    error — before, the answer was a made-up `0.0.3`.
  - After review: the commands work in `.fcm/` of the project, not in the project folder itself
    — before, the manager wrote its cache folders into the project root and appended its list of
    caches to the project's `README.md`. Add `.fcm/` to `.gitignore`; a cache built by an older
    `fcm` in the project root is not read (remove the 64-character folders, `archives/`, `locals/`).
  - After review: an `fcm` section of another shape is an error that names the field
    (`"fcm.packages" is not a list of strings`) — before, `fcm init ./pkg.tgz` over
    `"packages": "keep-me"` wrote the list again without it.
  - After review: `fcm searchparam` gives the manager the `packageManager` of the section like the
    other commands — before, it dropped it, got another cache key and installed again.
  - After review: a registry that is named and empty is an error, not the default registry taken
    without a word — `Config.registry: ""` is `INVALID_CONFIG` when the manager is made,
    `"fcm.registry": ""` and `fcm init --registry` with no address are errors of the CLI. The default
    registry is for a field that is not there.
  - If your program imports a FHIR package from `node_modules` of the project, install it yourself:
    `fcm init` no longer does.

## 0.0.38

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
