# Migrating to the shared context

How to move code written against an older `@atomic-ehr/fhir-canonical-manager` to 0.1.x, where the
manager is one part of a context an application shares between its libraries
([`@atomic-ehr/core`](https://github.com/atomic-ehr/core): fhir-canonical-manager, fhirschema,
fhirpath). Every "now" example here is compiled by `bunx tsc --noEmit`
(`test/types/migration.types.ts`).

## The shape now

```ts
import { createCanonicalManager, createCache } from "@atomic-ehr/fhir-canonical-manager";

const cache = createCache(); // the one the application shares with fhirschema
const fcm = createCanonicalManager({
  packages: ["hl7.fhir.r4.core@4.0.1", "hl7.fhir.us.core@6.1.0"],
  workingDir: ".fcm",
  cache,
});
await fcm.init();

const entry = await fcm.resolveEntry(url, {
  sourceContext: { package: { name: "hl7.fhir.us.core", version: "6.1.0" } },
});
const resource = await fcm.read(entry);
```

The manager is the root of the context: it takes no context itself. What it gives the others is the
port `Canonicals` of `@atomic-ehr/core` — `resolveEntry`, `read`, `revision` — and what it takes from
the application is one option, `cache`.

Three rules the rest follows from:

1. **State is the manager's, cache is the application's.** The index, the packages and `report()` are
   state and change whole or not at all. What can be computed again is kept in `Config.cache`
   ([cache.md](./cache.md)).
2. **`revision()` says when answers may have changed.** Who keeps something computed from an answer
   keeps it under that number.
3. **Nothing is guessed and nothing is silent.** A wrong input is an error with a code; a choice
   between several answers is a rule you can read ([pinning.md](./pinning.md)) and configure.

## What to change, by what you wrote

| You wrote | Write now | Since |
| --- | --- | --- |
| `resource.id` to get back to the entry, or `entry.id` as the FHIR id | `entry.id` is the manager's name for the entry (what `read` takes); `resource.id` is the resource's own id, or none | 0.1.0 |
| `Resource` used where a `Reference` is expected | `Resource` no longer extends `Reference`; pass the entry | 0.1.0 |
| `catch { /* not found */ }` around `resolve` / `resolveEntry` | `isNotFound(error)` — only `NOT_FOUND` and `NO_MATCH` are misses; `AMBIGUOUS`, `OUTSIDE_CONTEXT` (new in 0.1.0), `READ_FAILED`, `IO_FAILED` are not | 0.1.0 |
| relied on "the first entry of the index" for a url two packages hold | give `sourceContext`, or `{ version }`, or set `Config.choice`; see "Which entry answers" below | 0.1.0 |
| `packages: ["name@"]`, `"name#1.0.0"`, `"name@^1"` | `name`, `name@version`, an address or a path; anything else is `INVALID_PACKAGE_REF` | 0.1.0 |
| `registry: ""` to mean the default | leave the field out; a named, empty registry is `INVALID_CONFIG` | 0.1.0 |
| a manager written by hand (`{ resolveEntry, read, … }`) | add `revision(): number`, or build it with `createResolver({ resolveEntry, read, revision })` | 0.0.38 |
| a manager written by hand, again | add `prune(): Promise<string[]>` — `async () => []` when it keeps nothing on disk; `createResolver` has it | 0.2.0 |
| removed old cache folders by hand | `await fcm.prune()` (`fcm prune`): removes what the manager does not name and returns the paths | 0.2.0 |
| `resolveMissing` that brought in `hl7.fhir.r<N>.examples`, `.corexml` or `.search` for a url of the core | name the package in `packages`, or set `resolveMissing.allowCore: true`; without it every package named `hl7.fhir.r<N>[b].<part>` is held back and the url is `NOT_FOUND` | 0.3.0 |
| `import { CanonicalManager }` used as a function: `CanonicalManager(config)` | `createCanonicalManager(config)`; `CanonicalManager` is the type of what it returns | 0.4.0 |
| `ReferenceManager()` as a function; the types `TCanonicalManager`, `ReferenceManagerType` | `createReferenceManager()`; the types are `CanonicalManager` and `ReferenceManager` | 0.4.0 |
| `preprocessPackage: (ctx) => …` | `patches: { packageJson: [(pkg, packageJson) => …], fhirResource: [(pkg, resource) => …] }` — a handler returns the changed value, or `undefined` to leave it; the option is `INVALID_CONFIG` now | 0.4.0 |
| `ignorePackageIndex: true` / `false` | `packageIndex: "regenerate"` / `"use"`; the option is `INVALID_CONFIG` now | 0.4.0 |
| a token for the registry in `~/.npmrc` or `~/.bunfig.toml` | the installer no longer reads the user's files; it gets the environment of the process — name the token there (`npm_config_//host/path/:_authToken` for npm, `NPM_CONFIG_TOKEN` for bun) and name exact versions, or give a user name and a password in the address (`registry: "https://user:password@host/…"`). See "Environment Variables" in [cli-reference.md](./cli-reference.md#environment-variables) | 0.4.0 |
| `packageIndex: null`, `choice: null`, a `packageManager` that is not `"bun"` or `"npm"` | leave the option out for its default; anything else is `INVALID_CONFIG` | 0.4.0 |
| a cache of your own over the manager's answers | key it by `fcm.revision()` read before the question | 0.0.38 |
| removed the cache folder by hand to read packages again | `await Promise.all([fcm.flushCache(), fcm.init()])` — asked together, a reader sees one change. A local folder or an archive: add it again (`addLocalPackage`, `addTgzPackage`) | 0.0.38 |
| changed an object the manager answered (`entry.package.version = …`) | answers are copies; change your own | 0.0.38 |
| `fcm init` to get packages into `node_modules` of the project | it installs into `.fcm/`; install what your program imports yourself | 0.1.0 |
| `workingDir` = the project root | a folder of its own (`.fcm`): the manager writes a `README.md` and cache folders there | 0.1.0 |

### A resource has its own id

`read`, `resolve` and `search` used to write the id of the index entry over the `id` of the resource.
Now the answer is the resource as its package holds it.

```ts
const entry = await fcm.resolveEntry(url);
const resource = await fcm.read(entry);
entry.id;    // the manager's: what `read` takes
resource.id; // the resource's own, or undefined
```

A file that is another kind of resource than the index says is `READ_FAILED`.

### A miss is a code

```ts
try {
  return await fcm.resolveEntry(url);
} catch (error) {
  if (isNotFound(error)) return undefined; // NOT_FOUND or NO_MATCH
  throw error;                             // everything else is an error, not a miss
}
```

Never read the message of an error. Codes are stable (`FcmErrorCode`).

### Which entry answers

Before 0.1.0 a url held by several packages was answered by the first entry of the index (the order
of the disk), or by the nearest dependency whatever it held. Now it is the rule of the HL7 guidance
([pinning.md](./pinning.md); README, "Which entry answers"): the package of the reference, else
every package it depends on, else everything loaded — and among those the most recent version of the
resource. **Answers change** where two loaded packages define the same url: with the core package and
the extensions pack both loaded, an extension both define is the one of the pack.

To keep a question exact, say what you know:

```ts
await fcm.resolveEntry(url, { sourceContext: { package: { name, version } } }); // where the reference is written
await fcm.resolveEntry(url, { version: "4.0.1" });                               // the version of the resource
```

To fail instead of choosing:

```ts
createCanonicalManager({
  packages,
  workingDir: ".fcm",
  choice: { outsideContext: "error", several: "errorIfDifferent" },
});
```

What was chosen between equals, or outside the context, is in `fcm.report()` (`same-version`,
`outside-context`).

### A manager of your own

`revision()` is required of every manager. A resolver that never changes may leave it out of
`createResolver` (it is `0`); one that changes grows it.

```ts
let revision = 0;
const mine = createResolver({
  resolveEntry: async (canonical) => { /* … or throw new FcmError("NOT_FOUND", …) */ },
  read: async (entry) => { /* … */ },
  revision: () => revision, // a counter: whole, never back, never the same for another state
});
const fcm = chainManagers(createMemoryManager(structureDefinitions), mine);
```

### Something kept over the manager's answers

```ts
const asked = fcm.revision();
const key = `${asked}:${url}`;
const known = kept.get(key);
if (known) return known;
const entry = await fcm.resolveEntry(url);
if (fcm.revision() === asked) kept.set(key, entry); // the index did not change meanwhile
return entry;
```

fhirschema does exactly this with its schemas. An entry kept across a change may be
`INVALID_REFERENCE` for `read` — ask `resolveEntry` again when the revision has moved.

### Module-level caches

There are none. What the manager can compute again (lists of search parameters, what
`createXverResolver` reads and builds) is in the cache given as `Config.cache` /
`XverResolverConfig.cache`, or in one of its own. To forget only that: `cache.clear()` — it changes no
answer and no `revision()`. The manager's `flushCache()` is another thing: it also drops the index and
the records on disk, moves `revision()`, and the manager has to be `init()`-ed again.

## Under one context

With `system()` of `@atomic-ehr/core` the manager is a step like any other; the steps after it see it
as `ctx.fcm`.

```ts
import { type Canonicals, system } from "@atomic-ehr/core";
import { closeCanonicals, createCache, provideCanonicals } from "@atomic-ehr/fhir-canonical-manager";

const { ctx, destroy } = await system()
  .use(() => ({ cache: createCache() }))
  .use(provideCanonicals({ packages, workingDir: ".fcm" }), closeCanonicals)
  .start();

const port: Canonicals = ctx.fcm; // what another library asks of it
```

`provideCanonicals(config)` makes the manager over `ctx.cache` and initializes it: the packages are
installed and indexed when the step returns. `closeCanonicals` destroys it when the system is closed.
The step takes the options of `CanonicalManager` without `cache` — a `cache` given to it is
`INVALID_CONFIG`, not an option dropped without a word. The compiler checks the order: the step does
not typecheck before a step that gives `cache`.

fhirschema adds its steps after this one (`provideSchemas`, `provideFhirpath`, `provideValidator` —
see its `docs/migrating-to-ctx.md`).

## What is not there

- **No `reload()`.** Adding a local folder or an archive again reads its source again; a package
  named by its name or by an address is not read again that way. `flushCache()` and `init()` asked
  one after the other without waiting in between are one change for a reader; if that `init()`
  fails, the manager is empty until one succeeds ([cache.md](./cache.md), "Reading the packages
  again").
- **The manager does not validate what it loads.**
- **A package named by an address or as `name@latest`** is keyed by its name, not by its content:
  a new release under the same name is read after `flushCache()`.

## Checklist

- [ ] No code reads `resource.id` as the id of an entry, or `entry.id` as a FHIR id.
- [ ] Every `catch` around a lookup asks `isNotFound(error)`.
- [ ] Questions about a url several packages hold give `sourceContext` or `version`, or `Config.choice` is set.
- [ ] Package references are `name`, `name@version`, an address or a path.
- [ ] A manager written by hand has `revision()`.
- [ ] The manager is made with `createCanonicalManager(config)`; `preprocessPackage` and `ignorePackageIndex` are gone from the options.
- [ ] With `resolveMissing`, the packages of the FHIR specification are in `packages` (or `allowCore: true` is set).
- [ ] Anything kept over the manager's answers is keyed by `revision()`.
- [ ] `workingDir` is a folder of its own; `.fcm/` is in `.gitignore`.
- [ ] The application makes one `createCache()` and gives it to the manager and to fhirschema.
