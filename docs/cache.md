# What a manager keeps, and where

A manager holds two kinds of things. They are kept apart on purpose.

## State — the manager's own, never in a cache

State cannot be computed again from something else the manager holds. Losing it changes answers.

- the index in place (entries, packages, references) and the cache key it is under;
- the list of packages asked for, the local folders and the archives added;
- what was said in `report()`;
- what `resolveMissing` remembers: the urls it did not find, how many installs are left;
- `revision()`.

State changes whole or not at all: a new index is built aside and put in place in one step (README,
"What the number stands on"). It is never put into `Config.cache`, and clearing that cache changes no
answer and no `revision()`.

## Cache — what can be computed again

Everything here is derived from state and can be dropped at any moment; the next question computes it
again. It is kept in a cache of [`@atomic-ehr/core`](https://github.com/atomic-ehr/core)
(`createCache()`, re-exported by this package), in namespaces with a fixed size:

| namespace | key | value | size (constant) |
| --- | --- | --- | --- |
| `fcm.searchParameters` | resource type | the list `getSearchParametersForResource` answers | `SEARCH_PARAMETERS_KEPT` = 1 000 |
| `fcm.xver.tables` | FHIR version | the path table read (or that there is none) | `XVER_TABLES_KEPT` = 100 |
| `fcm.xver.targetTypes` | type name | what the name is in the target version | `XVER_TARGET_TYPES_KEPT` = 10 000 |
| `fcm.xver.definitions` | url | the StructureDefinition built | `XVER_DEFINITIONS_KEPT` = 10 000 |

The rules are those of the cache, the same for every library that uses it:

- the same question asked twice at once is computed once;
- an error is never kept; `undefined` ("not known") is never kept;
- past its size a namespace drops the least recently used value, which is computed again when asked;
- what is handed out is a copy — a caller cannot change what is kept.

## Sharing one cache

```typescript
import { CanonicalManager, createCache, createXverResolver } from "@atomic-ehr/fhir-canonical-manager";

const cache = createCache();                     // one for the application
const xver = createXverResolver({ tables, fhirVersion: "4.0.1", targetTypes, cache });
const fcm = CanonicalManager({ packages, workingDir, resolvers: [xver], cache });
```

`Config.cache` and `XverResolverConfig.cache` take the cache an application shares between its libraries
(fhirschema takes the same one as `createContext({ fcm, cache })`). Left out, each manager makes one of
its own. Anything given that is not a cache is `INVALID_CONFIG` when the manager is made.

Several managers may share one cache. Every key carries an id of the manager that wrote it, made when
the manager is made, so:

- two managers never read each other's values, even for the same resource type or url;
- a manager that changes forgets **its own** keys only.

A namespace has one size for everyone in the cache: the sizes are the constants above, exported, not
options.

An application that builds one context with `system()` of `@atomic-ehr/core` takes the manager as a
step, over the cache of the context:

```typescript
import { system } from "@atomic-ehr/core";
import { closeCanonicals, createCache, provideCanonicals } from "@atomic-ehr/fhir-canonical-manager";

const { ctx, destroy } = await system()
  .use(() => ({ cache: createCache() }))
  .use(provideCanonicals({ packages, workingDir }), closeCanonicals)   // ctx.fcm, initialized
  .start();
```

`provideCanonicals` takes the options of `CanonicalManager` without `cache` (a `cache` given to it is
`INVALID_CONFIG`); `closeCanonicals` destroys the manager when the system is closed, and what it kept
in the cache goes with it. The step needs `ctx.cache` before it: the compiler says so in TypeScript,
and a context without a cache is `INVALID_CONFIG` when the system starts — the step never makes a cache
of its own. Its options are taken when the step is made; what is written into the config object
afterwards is not read.

## When the cache is forgotten

- `CanonicalManager`: whenever the index changes — a package added, fetched or put back, `destroy`,
  `flushCache`, a new `init`. A list being read at that moment is given to who asked and is not kept:
  it is the answer of the index that was.
- `createXverResolver`: on `flushCache()` and on `destroy()` — the tables, the type kinds and the
  definitions are read and built again when asked next. Call `flushCache()` after the packages
  `targetTypes` reads have changed; `destroy()` a resolver you are done with, so that nothing of it
  stays in a cache it shares.

## An answer is of one index

`resolve`, `search` and `getSearchParametersForResource` find entries and then read their files. Both
steps are of one index: the index and its report are taken together, and the files are read from that
index without waiting for a change in between — entries of one index are never read from another. So
a package replaced while a question is being answered does not mix into the answer: who asked gets the
answer of the index that was, the next question gets the new one.

One case makes the answer again: the files of that index were removed under it (`flushCache()` removes
them before it drops the index). Then the whole question is asked again, of the index in place. Without
a change of the index nothing is repeated, so an error of a file that is simply broken is thrown as it
is.

`resolveEntry` reads files in one case only — `choice.several: "errorIfDifferent"` compares the
candidates to say whether they differ — and follows the same rule there: the choice is made again when
the index was replaced while the candidates were read.

`read(entry)` is the other way in: it reads an entry from the index in place, whichever index the entry
came from. An entry kept across a change may then be `INVALID_REFERENCE` — ask `resolveEntry` again when
`revision()` has moved.

What is given as `cache` must be a cache — `namespace`, `clear` and `stats`; anything else is
`INVALID_CONFIG` when the manager is made.

## Reading the packages again — there is no `reload()`

Every way an answer can change already goes through one build-aside-and-swap step, so a separate
`reload()` would add nothing:

- a package whose source changed — add it again: `addLocalPackage`, `addTgzPackage`, and `addPackages`
  with the path of an archive, read the source anew, and a failed build leaves the manager as it was.
  A package named by its name (`name`, `name@version`, `name@latest`) or by an address is **not** read
  again by adding it again: the list of packages is the same, so nothing is built (FHIR-114);
- everything, from the registry — `flushCache()` then `init()`. Asked one after the other without
  waiting in between, they are one change for a reader: a question asked meanwhile waits for both and
  is answered by the new index.

What this does **not** give: if that `init()` fails (no network), the manager is empty until an `init()`
succeeds — `flushCache()` has already removed the records on disk. Rebuilding from the registry aside
and swapping only on success needs a folder per build rather than per list of packages; that is tracked
with the clean-up of old cache folders (FHIR-113) and content-addressed keys for packages named by an
address or `@latest` (FHIR-114).
